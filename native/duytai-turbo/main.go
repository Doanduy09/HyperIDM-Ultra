// [VERIFIED-GOLDEN: part1-native-turbo-engine | 2026-12-06 | DO NOT MODIFY UNLESS TARGETED]
package main

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"
)

const (
	turboProtoVersion = 1
	turboAppVersion   = "7.8.0"
	defaultUserAgent  = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
	sparseThreshold   = 32 * 1024 * 1024
	writeCoalesceSize = 1024 * 1024
	readChunkSize     = 256 * 1024
)

var (
	errFatalRange = errors.New("fatal range error")
	errDiskWrite  = errors.New("disk write error")
)

type StartConfig struct {
	ID                  string            `json:"id"`
	URL                 string            `json:"url"`
	FinalURL            string            `json:"finalUrl"`
	FilePath            string            `json:"filePath"`
	SaveDir             string            `json:"saveDir"`
	FileName            string            `json:"fileName"`
	StateFilePath       string            `json:"stateFilePath"`
	MaxConnections      int               `json:"maxConnections"`
	MaxBytesLimit       int64             `json:"maxBytesLimit"`
	Headers             map[string]string `json:"headers"`
	HeadersOrigin       string            `json:"headersOrigin"`
	UserAgent           string            `json:"userAgent"`
	AllowInsecureTLS    bool              `json:"allowInsecureTls"`
	EnforceSafeURL      bool              `json:"enforceSafeUrl"`
	KeepStateOnComplete bool              `json:"keepStateOnComplete"`
	InitialLimitBps     int64             `json:"initialLimitBps"`
	ReservedPaths       []string          `json:"reservedPaths"`
}

type ControlCommand struct {
	Cmd string `json:"cmd"`
	Bps int64  `json:"bps"`
}

type JournalSegment struct {
	ID        int    `json:"id"`
	Start     int64  `json:"start"`
	Current   int64  `json:"current"`
	Committed int64  `json:"committed"`
	End       int64  `json:"end"`
	Status    string `json:"status"`
}

type JournalFile struct {
	ID              string           `json:"id"`
	URL             string           `json:"url"`
	FinalURL        string           `json:"finalUrl"`
	FileName        string           `json:"fileName"`
	FilePath        string           `json:"filePath"`
	TotalBytes      int64            `json:"totalBytes"`
	ProbeTotalBytes int64            `json:"probeTotalBytes"`
	DownloadedBytes int64            `json:"downloadedBytes"`
	AcceptRanges    bool             `json:"acceptRanges"`
	ETag            string           `json:"etag"`
	LastModified    string           `json:"lastModified"`
	MaxConnections  int              `json:"maxConnections"`
	ElapsedMs       int64            `json:"elapsedMs"`
	Segments        []JournalSegment `json:"segments"`
}

type SegmentSummary struct {
	ID       int    `json:"id"`
	Start    int64  `json:"start"`
	Current  int64  `json:"current"`
	End      int64  `json:"end"`
	Status   string `json:"status"`
	SpeedBps int64  `json:"speedBps"`
	IP       string `json:"ip"`
	Progress int    `json:"progress"`
}

type OutEvent struct {
	Type              string           `json:"type"`
	Proto             int              `json:"proto,omitempty"`
	Version           string           `json:"version,omitempty"`
	FinalURL          string           `json:"finalUrl,omitempty"`
	FileName          string           `json:"fileName,omitempty"`
	FilePath          string           `json:"filePath,omitempty"`
	TotalBytes        int64            `json:"totalBytes,omitempty"`
	ProbeTotalBytes   int64            `json:"probeTotalBytes,omitempty"`
	DownloadedBytes   int64            `json:"downloadedBytes,omitempty"`
	AcceptRanges      bool             `json:"acceptRanges,omitempty"`
	ETag              string           `json:"etag,omitempty"`
	LastModified      string           `json:"lastModified,omitempty"`
	MimeType          string           `json:"mimeType,omitempty"`
	ServerHeader      string           `json:"serverHeader,omitempty"`
	Protocol          string           `json:"protocol,omitempty"`
	CurrentSpeedBps   int64            `json:"currentSpeedBps,omitempty"`
	PeakSpeedBps      int64            `json:"peakSpeedBps,omitempty"`
	EtaSeconds        *int64           `json:"etaSeconds,omitempty"`
	ElapsedMs         int64            `json:"elapsedMs,omitempty"`
	StealCount        int64            `json:"stealCount,omitempty"`
	RecycleCount      int64            `json:"recycleCount,omitempty"`
	CdnIPs            []string         `json:"cdnIps,omitempty"`
	Segments          []SegmentSummary `json:"segments,omitempty"`
	SegmentsSummarized bool            `json:"segmentsSummarized,omitempty"`
	StatusCode        int              `json:"statusCode,omitempty"`
	Reason            string           `json:"reason,omitempty"`
	Error             string           `json:"error,omitempty"`
}

// nonBlockingEmitter writes NDJSON frames to stdout without letting a slow parent stall workers.
type nonBlockingEmitter struct {
	progCh chan OutEvent
	critCh chan OutEvent
	doneCh chan struct{}
	wg     sync.WaitGroup
}

func newEmitter() *nonBlockingEmitter {
	e := &nonBlockingEmitter{
		progCh: make(chan OutEvent, 4),
		critCh: make(chan OutEvent, 16),
		doneCh: make(chan struct{}),
	}
	e.wg.Add(1)
	go func() {
		defer e.wg.Done()
		w := bufio.NewWriterSize(os.Stdout, 64*1024)
		enc := json.NewEncoder(w)
		enc.SetEscapeHTML(false)
		flush := func(ev OutEvent) {
			_ = enc.Encode(ev)
			_ = w.Flush()
		}
		for {
			select {
			case ev := <-e.critCh:
				flush(ev)
			case <-e.doneCh:
				for {
					select {
					case ev := <-e.critCh:
						flush(ev)
					default:
						return
					}
				}
			default:
				select {
				case ev := <-e.critCh:
					flush(ev)
				case ev := <-e.progCh:
					flush(ev)
				case <-e.doneCh:
					for {
						select {
						case ev := <-e.critCh:
							flush(ev)
						default:
							return
						}
					}
				}
			}
		}
	}()
	return e
}

func (e *nonBlockingEmitter) EmitProgress(ev OutEvent) {
	select {
	case e.progCh <- ev:
	default:
		// Drop stale progress frame under backpressure; never stall data plane.
	}
}

func (e *nonBlockingEmitter) EmitCritical(ev OutEvent) {
	e.critCh <- ev
}

func (e *nonBlockingEmitter) Close() {
	close(e.doneCh)
	e.wg.Wait()
}

// tokenBucket implements a thread-safe dynamic byte-rate limiter shared across all workers.
type tokenBucket struct {
	mu       sync.Mutex
	bps      int64
	tokens   float64
	lastTime time.Time
}

func newTokenBucket(initialBps int64) *tokenBucket {
	return &tokenBucket{
		bps:      maxInt64(0, initialBps),
		tokens:   float64(maxInt64(64*1024, initialBps/10)),
		lastTime: time.Now(),
	}
}

func (tb *tokenBucket) SetLimit(bps int64) {
	tb.mu.Lock()
	defer tb.mu.Unlock()
	if bps < 0 {
		bps = 0
	}
	tb.bps = bps
	tb.lastTime = time.Now()
	tb.tokens = float64(maxInt64(64*1024, bps/10))
}

func (tb *tokenBucket) IsLimited() bool {
	tb.mu.Lock()
	defer tb.mu.Unlock()
	return tb.bps > 0
}

func (tb *tokenBucket) Wait(ctx context.Context, n int) error {
	if n <= 0 {
		return nil
	}
	tb.mu.Lock()
	bps := tb.bps
	if bps <= 0 {
		tb.mu.Unlock()
		return nil
	}
	now := time.Now()
	dt := now.Sub(tb.lastTime).Seconds()
	if dt > 0 {
		maxBurst := float64(maxInt64(64*1024, bps/10))
		tb.tokens = math.Min(maxBurst, tb.tokens+dt*float64(bps))
		tb.lastTime = now
	}
	tb.tokens -= float64(n)
	if tb.tokens >= 0 {
		tb.mu.Unlock()
		return nil
	}
	waitSec := (-tb.tokens) / float64(bps)
	if waitSec > 2.0 {
		// Cap single sleep to 2s so dynamic limit raises or pause react promptly.
		waitSec = 2.0
		tb.tokens = -float64(bps) * 2.0
	}
	tb.mu.Unlock()

	timer := time.NewTimer(time.Duration(waitSec * float64(time.Second)))
	select {
	case <-ctx.Done():
		timer.Stop()
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

type Segment struct {
	id         int
	start      int64
	current    atomic.Int64
	committed  atomic.Int64
	end        atomic.Int64 // inclusive; -1 means unknown length
	status     string       // guarded by engine.mu
	speedBps   atomic.Int64
	bytesWin   atomic.Int64
	lastDataMs atomic.Int64
	retries    int
	slowTicks  int
	cancelFn   context.CancelFunc
}

type speedSample struct {
	bytes int64
	dt    float64
}

type TurboEngine struct {
	cfg           StartConfig
	emitter       *nonBlockingEmitter
	dialer        *safeDialer
	limiter       *tokenBucket
	sessionCache  tls.ClientSessionCache
	transports    []*http.Transport
	clients       []*http.Client
	bufPool       sync.Pool
	origHeaders   http.Header
	initialOrigin string

	ctx       context.Context
	cancelCtx context.CancelFunc

	mu                sync.Mutex
	file              *os.File
	finalURL          string
	fileName          string
	filePath          string
	stateFilePath     string
	totalBytes        int64
	probeTotalBytes   int64
	acceptRanges      bool
	etag              string
	lastModified      string
	mimeType          string
	serverHeader      string
	protocol          string
	segments          []*Segment
	nextSegID         int
	effectiveConns    int
	targetConns       int
	activeWorkers     int
	rateLimitUntilMs  int64
	lastCongestionMs  int64
	lastAimdStepMs    int64
	pausedRequested   bool
	canceledRequested bool
	fatalErr          error
	fatalStatusCode   int

	downloadedBytes   atomic.Int64
	sessionStartBytes int64
	startTime         time.Time
	priorElapsedMs    int64
	currentSpeedBps   atomic.Int64
	peakSpeedBps      atomic.Int64
	stealCount        atomic.Int64
	recycleCount      atomic.Int64

	wg            sync.WaitGroup
	journalMu     sync.Mutex
	lastJournalAt time.Time
}

func newTurboEngine(cfg StartConfig, emitter *nonBlockingEmitter) *TurboEngine {
	if cfg.MaxConnections < 1 {
		cfg.MaxConnections = 64
	}
	if cfg.MaxConnections > 128 {
		cfg.MaxConnections = 128
	}
	if cfg.UserAgent == "" {
		cfg.UserAgent = defaultUserAgent
	}
	enforceSafe := cfg.EnforceSafeURL || isHostPublic(cfg.URL)
	dialer := newSafeDialer(enforceSafe)
	ctx, cancel := context.WithCancel(context.Background())

	origHeaders := make(http.Header)
	for k, v := range cfg.Headers {
		low := strings.ToLower(strings.TrimSpace(k))
		if low == "" || low == "host" || low == "range" || low == "if-range" || low == "accept-encoding" {
			continue
		}
		origHeaders.Set(k, v)
	}
	if origHeaders.Get("User-Agent") == "" {
		origHeaders.Set("User-Agent", cfg.UserAgent)
	}
	if origHeaders.Get("Accept") == "" {
		origHeaders.Set("Accept", "*/*")
	}
	initOrigin := cfg.HeadersOrigin
	if initOrigin == "" {
		initOrigin = urlOrigin(cfg.URL)
	}

	// Build K independent *http.Transport instances sharing a single TLS ClientSessionCache
	// so HTTP/2 does NOT collapse K parallel workers onto 1 single TCP socket.
	poolSize := cfg.MaxConnections
	if poolSize > 64 {
		poolSize = 64
	}
	if poolSize < 1 {
		poolSize = 1
	}
	sessCache := tls.NewLRUClientSessionCache(256)
	transports := make([]*http.Transport, poolSize)
	clients := make([]*http.Client, poolSize)
	checkRedir := makeRedirectChecker(initOrigin, origHeaders, enforceSafe)

	for i := 0; i < poolSize; i++ {
		tr := &http.Transport{
			Proxy:                 nil, // Never silently inherit env proxies that bypass DialContext SSRF guard.
			DialContext:           dialer.DialContext,
			ForceAttemptHTTP2:     true,
			DisableCompression:    true, // Critical: preserve raw Content-Length / Range byte offsets.
			MaxIdleConns:          4,
			MaxIdleConnsPerHost:   2,
			MaxConnsPerHost:       2,
			IdleConnTimeout:       30 * time.Second,
			TLSHandshakeTimeout:   12 * time.Second,
			ResponseHeaderTimeout: 18 * time.Second,
			ExpectContinueTimeout: 1 * time.Second,
			ReadBufferSize:        512 * 1024,
			WriteBufferSize:       64 * 1024,
			TLSClientConfig: &tls.Config{
				MinVersion:         tls.VersionTLS12,
				ClientSessionCache: sessCache,
				InsecureSkipVerify: cfg.AllowInsecureTLS,
			},
		}
		transports[i] = tr
		clients[i] = &http.Client{
			Transport:     tr,
			CheckRedirect: checkRedir,
		}
	}

	e := &TurboEngine{
		cfg:           cfg,
		emitter:       emitter,
		dialer:        dialer,
		limiter:       newTokenBucket(cfg.InitialLimitBps),
		sessionCache:  sessCache,
		transports:    transports,
		clients:       clients,
		origHeaders:   origHeaders,
		initialOrigin: initOrigin,
		ctx:           ctx,
		cancelCtx:     cancel,
		finalURL:      cfg.FinalURL,
		fileName:      cfg.FileName,
		filePath:      cfg.FilePath,
		stateFilePath: cfg.StateFilePath,
		effectiveConns: cfg.MaxConnections,
		targetConns:    cfg.MaxConnections,
	}
	if e.finalURL == "" {
		e.finalURL = cfg.URL
	}
	e.bufPool.New = func() any {
		b := make([]byte, readChunkSize)
		return &b
	}
	return e
}

func (e *TurboEngine) closeTransports() {
	for _, tr := range e.transports {
		if tr != nil {
			tr.CloseIdleConnections()
		}
	}
}

func (e *TurboEngine) buildRequest(ctx context.Context, targetURL string, rangeStart, rangeEnd int64, openEnded bool, includeIfRange bool) (*http.Request, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return nil, err
	}
	for k, vals := range e.origHeaders {
		req.Header[k] = append([]string(nil), vals...)
	}
	stripSensitiveHeaders(req.Header, e.initialOrigin, targetURL)
	req.Header.Set("Accept-Encoding", "identity")
	if req.Header.Get("Referer") == "" {
		if pu, err := url.Parse(targetURL); err == nil && pu.Scheme != "" && pu.Host != "" {
			req.Header.Set("Referer", pu.Scheme+"://"+pu.Host+"/")
		}
	}
	if openEnded {
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-", rangeStart))
	} else if rangeEnd >= rangeStart {
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", rangeStart, rangeEnd))
		if includeIfRange {
			strongEtag := strings.TrimSpace(e.etag)
			if strongEtag != "" && !strings.HasPrefix(strings.ToUpper(strongEtag), "W/") {
				req.Header.Set("If-Range", strongEtag)
			} else if strings.TrimSpace(e.lastModified) != "" {
				req.Header.Set("If-Range", strings.TrimSpace(e.lastModified))
			}
		}
	}
	return req, nil
}

var (
	reContentRange = regexp.MustCompile(`(?i)^bytes\s+(\d+)-(\d+)/(\d+|\*)$`)
	reFnStar       = regexp.MustCompile(`(?i)filename\*=(?:UTF-8|utf-8|ISO-8859-1|US-ASCII)?''"?([^";\r\n]+)"?`)
	reFnPlain      = regexp.MustCompile(`(?i)filename="?([^";\r\n]+)"?`)
	reBadNameChars = regexp.MustCompile(`[<>:"/\\|?\x00-\x1F\x{202A}-\x{202E}\x{2066}-\x{2069}]`)
	reGenericName  = regexp.MustCompile(`(?i)^(?:download|downloading|uc|export|file|attachment|index|videoplayback)(?:\.[a-z0-9]{1,5})?$`)
)

func isGenericName(name string) bool {
	base := strings.TrimSpace(filepath.Base(name))
	if base == "" || base == "." || base == "/" {
		return true
	}
	return reGenericName.MatchString(base)
}

func sanitizeFileName(name string) string {
	name = strings.TrimSpace(name)
	if name == "" {
		return ""
	}
	name = strings.ReplaceAll(name, "\\", "/")
	name = filepath.Base(name)
	name = reBadNameChars.ReplaceAllString(name, "_")
	name = strings.TrimSpace(name)
	// Reject dot-only components (".", "..", "...") that can escape saveDir via filepath.Join.
	if name == "" || strings.Trim(name, ". ") == "" {
		return ""
	}
	return name
}

func ensureInsideDir(dir, candidate string) bool {
	absDir, err1 := filepath.Abs(dir)
	absCand, err2 := filepath.Abs(candidate)
	if err1 != nil || err2 != nil {
		return false
	}
	rel, err := filepath.Rel(absDir, absCand)
	if err != nil || rel == "" || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return false
	}
	return true
}

// createUniqueFileShared atomically creates a new file with O_CREATE|O_EXCL (Win32 CREATE_NEW),
// guaranteeing two concurrent native jobs can never clobber the same output path.
func createUniqueFileShared(saveDir, fileName string, reserved []string) (*os.File, string, error) {
	resSet := make(map[string]struct{}, len(reserved))
	for _, p := range reserved {
		if p != "" {
			resSet[strings.ToLower(filepath.Clean(p))] = struct{}{}
		}
	}
	safeName := sanitizeFileName(fileName)
	if safeName == "" {
		safeName = fmt.Sprintf("download_%d.bin", time.Now().UnixMilli())
	}
	ext := filepath.Ext(safeName)
	base := strings.TrimSuffix(safeName, ext)
	if base == "" {
		base = "download"
	}
	for i := 0; i < 10000; i++ {
		name := safeName
		if i > 0 {
			name = fmt.Sprintf("%s (%d)%s", base, i, ext)
		}
		cand := filepath.Join(saveDir, name)
		if !ensureInsideDir(saveDir, cand) {
			return nil, "", errors.New("resolved path escapes save directory")
		}
		if _, blocked := resSet[strings.ToLower(filepath.Clean(cand))]; blocked {
			continue
		}
		f, err := openFileExclusiveShared(cand)
		if err == nil {
			return f, cand, nil
		}
		if os.IsExist(err) {
			continue
		}
		return nil, "", err
	}
	fallback := filepath.Join(saveDir, fmt.Sprintf("%s_%d%s", base, time.Now().UnixMilli(), ext))
	f, err := openFileExclusiveShared(fallback)
	return f, fallback, err
}

func recoverUTF8FromLatin1(s string) string {
	hasHigh := false
	for i := 0; i < len(s); i++ {
		if s[i] >= 0x80 {
			hasHigh = true
			break
		}
	}
	if !hasHigh {
		return s
	}
	// If already valid multi-byte UTF-8 runes (from Go net/http raw header bytes), keep directly.
	if utf8.ValidString(s) {
		// Check if string contains Latin-1 mojibake (runes in U+0080..U+00FF only)
		allLatin1 := true
		var rawBytes []byte
		for _, r := range s {
			if r > 0xFF {
				allLatin1 = false
				break
			}
			rawBytes = append(rawBytes, byte(r))
		}
		if allLatin1 && utf8.Valid(rawBytes) {
			return string(rawBytes)
		}
		return s
	}
	return s
}

func parseContentDispositionFilename(cd string) string {
	if cd == "" {
		return ""
	}
	if m := reFnStar.FindStringSubmatch(cd); len(m) > 1 {
		if dec, err := url.QueryUnescape(strings.ReplaceAll(m[1], "+", "%2B")); err == nil {
			return sanitizeFileName(dec)
		}
		return sanitizeFileName(m[1])
	}
	if _, params, err := mime.ParseMediaType(cd); err == nil {
		if fn := params["filename"]; fn != "" {
			return sanitizeFileName(recoverUTF8FromLatin1(fn))
		}
	}
	if m := reFnPlain.FindStringSubmatch(cd); len(m) > 1 {
		raw := strings.Trim(strings.TrimSpace(m[1]), `"'`)
		return sanitizeFileName(recoverUTF8FromLatin1(raw))
	}
	return ""
}

func parseRetryAfter(val string, attempt int) time.Duration {
	fallback := time.Duration(500*(attempt+1)) * time.Millisecond
	val = strings.TrimSpace(val)
	if val == "" {
		return fallback
	}
	if sec, err := strconv.Atoi(val); err == nil && sec > 0 {
		d := time.Duration(sec) * time.Second
		if d > 5*time.Second {
			return 5 * time.Second
		}
		return d
	}
	if t, err := http.ParseTime(val); err == nil {
		if d := time.Until(t); d > 0 {
			if d > 5*time.Second {
				return 5 * time.Second
			}
			return d
		}
	}
	return fallback
}

func (e *TurboEngine) validate206(contentRange string, expectedStart, expectedEnd int64, allowOpenEnd bool) (int64, int64, int64, bool) {
	m := reContentRange.FindStringSubmatch(strings.TrimSpace(contentRange))
	if len(m) != 4 {
		return 0, 0, 0, false
	}
	start, err1 := strconv.ParseInt(m[1], 10, 64)
	end, err2 := strconv.ParseInt(m[2], 10, 64)
	if err1 != nil || err2 != nil || start != expectedStart || end < start {
		return 0, 0, 0, false
	}
	if !allowOpenEnd && expectedEnd >= expectedStart && end != expectedEnd {
		return 0, 0, 0, false
	}
	var total int64 = -1
	if m[3] != "*" {
		t, err3 := strconv.ParseInt(m[3], 10, 64)
		if err3 != nil || t <= end {
			return 0, 0, 0, false
		}
		total = t
		refTotal := e.probeTotalBytes
		if refTotal <= 0 {
			refTotal = e.totalBytes
		}
		if refTotal > 0 && total != refTotal {
			return 0, 0, 0, false
		}
	}
	return start, end, total, true
}

func (e *TurboEngine) tryLoadJournal() bool {
	if e.filePath == "" || e.stateFilePath == "" {
		return false
	}
	st, err := os.Stat(e.filePath)
	if err != nil || st.IsDir() {
		return false
	}
	candidates := []string{e.stateFilePath, e.stateFilePath + ".tmp"}
	for _, jp := range candidates {
		raw, err := os.ReadFile(jp)
		if err != nil || len(raw) == 0 {
			continue
		}
		var jf JournalFile
		if err := json.Unmarshal(raw, &jf); err != nil {
			continue
		}
		if len(jf.Segments) == 0 || !jf.AcceptRanges {
			continue
		}
		// Verify journal ownership: when both journal and job carry IDs, they MUST match
		// so concurrent or separate downloads of the same URL can never hijack each other's file.
		if jf.ID != "" && e.cfg.ID != "" {
			if jf.ID != e.cfg.ID {
				continue
			}
		} else {
			sameURL := (jf.URL != "" && (jf.URL == e.cfg.URL || jf.URL == e.finalURL)) ||
				(jf.FinalURL != "" && (jf.FinalURL == e.cfg.URL || jf.FinalURL == e.finalURL))
			if !sameURL {
				continue
			}
		}
		if e.totalBytes > 0 && jf.TotalBytes != e.totalBytes {
			return false
		}
		if e.etag != "" && jf.ETag != "" && e.etag != jf.ETag {
			return false
		}
		if e.lastModified != "" && jf.LastModified != "" && e.lastModified != jf.LastModified {
			return false
		}
		// Validate non-overlapping contiguous segment geometry against totalBytes and file size.
		sorted := make([]JournalSegment, len(jf.Segments))
		copy(sorted, jf.Segments)
		sort.Slice(sorted, func(i, j int) bool { return sorted[i].Start < sorted[j].Start })
		var cursor int64 = 0
		validGeom := true
		seenID := make(map[int]struct{}, len(sorted))
		for _, s := range sorted {
			if _, dup := seenID[s.ID]; dup {
				validGeom = false
				break
			}
			seenID[s.ID] = struct{}{}
			if s.Start != cursor || s.End < s.Start {
				validGeom = false
				break
			}
			cur := s.Committed
			if cur <= 0 && s.Current > s.Start {
				cur = s.Current
			}
			if cur < s.Start {
				cur = s.Start
			}
			if cur > s.End+1 {
				cur = s.End + 1
			}
			if cur > st.Size() {
				validGeom = false
				break
			}
			cursor = s.End + 1
		}
		if !validGeom || (jf.TotalBytes > 0 && cursor != jf.TotalBytes) {
			continue
		}

		if e.totalBytes <= 0 && jf.TotalBytes > 0 {
			e.totalBytes = jf.TotalBytes
		}
		if e.probeTotalBytes <= 0 && jf.ProbeTotalBytes > 0 {
			e.probeTotalBytes = jf.ProbeTotalBytes
		}
		if e.etag == "" && jf.ETag != "" {
			e.etag = jf.ETag
		}
		if e.lastModified == "" && jf.LastModified != "" {
			e.lastModified = jf.LastModified
		}
		e.acceptRanges = jf.AcceptRanges
		e.priorElapsedMs = jf.ElapsedMs

		segs := make([]*Segment, 0, len(sorted))
		var dl int64
		maxID := 0
		for _, s := range sorted {
			cur := s.Committed
			if cur <= 0 && s.Current > s.Start {
				cur = s.Current
			}
			if cur < s.Start {
				cur = s.Start
			}
			if cur > s.End+1 {
				cur = s.End + 1
			}
			seg := &Segment{
				id:    s.ID,
				start: s.Start,
			}
			seg.current.Store(cur)
			seg.committed.Store(cur)
			seg.end.Store(s.End)
			if cur > s.End && s.End >= 0 {
				seg.status = "completed"
			} else {
				seg.status = "pending"
			}
			if s.ID > maxID {
				maxID = s.ID
			}
			dl += maxInt64(0, cur-s.Start)
			segs = append(segs, seg)
		}
		e.segments = segs
		e.nextSegID = maxID + 1
		e.downloadedBytes.Store(dl)
		return true
	}
	return false
}

func (e *TurboEngine) saveJournal(syncFile bool, forceCompleted bool) {
	if e.stateFilePath == "" {
		return
	}
	e.journalMu.Lock()
	defer e.journalMu.Unlock()

	if syncFile {
		e.mu.Lock()
		f := e.file
		e.mu.Unlock()
		if f != nil {
			_ = f.Sync()
		}
	}

	e.mu.Lock()
	segs := make([]JournalSegment, 0, len(e.segments))
	for _, s := range e.segments {
		endVal := s.end.Load()
		cur := s.committed.Load()
		if cur < s.start {
			cur = s.start
		}
		if endVal >= s.start && cur > endVal+1 {
			cur = endVal + 1
		}
		st := "pending"
		if forceCompleted || (endVal >= 0 && cur > endVal) {
			st = "completed"
			if forceCompleted && endVal >= s.start {
				cur = endVal + 1
			}
		}
		segs = append(segs, JournalSegment{
			ID:        s.id,
			Start:     s.start,
			Current:   cur,
			Committed: cur,
			End:       endVal,
			Status:    st,
		})
	}
	elapsed := e.priorElapsedMs
	if !e.startTime.IsZero() {
		elapsed += time.Since(e.startTime).Milliseconds()
	}
	jf := JournalFile{
		ID:              e.cfg.ID,
		URL:             e.cfg.URL,
		FinalURL:        e.finalURL,
		FileName:        e.fileName,
		FilePath:        e.filePath,
		TotalBytes:      e.totalBytes,
		ProbeTotalBytes: e.probeTotalBytes,
		DownloadedBytes: e.downloadedBytes.Load(),
		AcceptRanges:    e.acceptRanges,
		ETag:            e.etag,
		LastModified:    e.lastModified,
		MaxConnections:  e.cfg.MaxConnections,
		ElapsedMs:       elapsed,
		Segments:        segs,
	}
	e.mu.Unlock()

	data, err := json.Marshal(jf)
	if err != nil {
		return
	}
	tmpPath := e.stateFilePath + ".tmp"
	tf, err := openFileShared(tmpPath, true, true)
	if err != nil {
		return
	}
	_, wErr := tf.Write(data)
	sErr := tf.Sync()
	cErr := tf.Close()
	if wErr == nil && sErr == nil && cErr == nil {
		_ = renameWithRetry(tmpPath, e.stateFilePath)
		e.lastJournalAt = time.Now()
	} else {
		_ = os.Remove(tmpPath)
	}
}

func (e *TurboEngine) initFreshSegments() {
	e.segments = nil
	e.downloadedBytes.Store(0)

	if !e.acceptRanges || e.totalBytes <= 0 {
		e.effectiveConns = 1
		e.targetConns = 1
		seg := &Segment{id: 0, start: 0, status: "pending"}
		if e.totalBytes > 0 {
			seg.end.Store(e.totalBytes - 1)
		} else {
			seg.end.Store(-1)
		}
		e.segments = []*Segment{seg}
		e.nextSegID = 1
		return
	}

	// Smart concurrency scaling: fast parallelism for medium files, capped cleanly for small files.
	smartCap := e.cfg.MaxConnections
	minSplit := int64(512 * 1024)
	if e.totalBytes < 256*1024 {
		smartCap = 1
	} else if e.totalBytes < 4*1024*1024 {
		minSplit = 128 * 1024
		if smartCap > 16 {
			smartCap = 16
		}
	} else if e.totalBytes < 16*1024*1024 {
		minSplit = 256 * 1024
		if smartCap > 32 {
			smartCap = 32
		}
	}
	if smartCap < 1 {
		smartCap = 1
	}
	e.targetConns = smartCap
	e.effectiveConns = smartCap

	// For googlevideo.com, slice into bounded 4MB chunks to defeat YouTube per-range throttling.
	if strings.Contains(strings.ToLower(e.finalURL), "googlevideo.com") && e.totalBytes > 4*1024*1024 {
		microSize := maxInt64(2*1024*1024, minInt64(8*1024*1024, (e.totalBytes+1023)/1024))
		numChunks := int((e.totalBytes + microSize - 1) / microSize)
		for i := 0; i < numChunks; i++ {
			st := int64(i) * microSize
			en := minInt64(e.totalBytes-1, int64(i+1)*microSize-1)
			seg := &Segment{id: i, start: st, status: "pending"}
			seg.current.Store(st)
			seg.committed.Store(st)
			seg.end.Store(en)
			e.segments = append(e.segments, seg)
		}
		e.nextSegID = numChunks
		return
	}

	count := int(minInt64(int64(smartCap), maxInt64(1, e.totalBytes/minSplit)))
	chunkSize := e.totalBytes / int64(count)
	for i := 0; i < count; i++ {
		st := int64(i) * chunkSize
		en := st + chunkSize - 1
		if i == count-1 {
			en = e.totalBytes - 1
		}
		seg := &Segment{id: i, start: st, status: "pending"}
		seg.current.Store(st)
		seg.committed.Store(st)
		seg.end.Store(en)
		e.segments = append(e.segments, seg)
	}
	e.nextSegID = count
}

func (e *TurboEngine) summarizeSegments(maxBuckets int) ([]SegmentSummary, bool) {
	e.mu.Lock()
	src := make([]*Segment, len(e.segments))
	copy(src, e.segments)
	statuses := make([]string, len(src))
	for i, s := range src {
		statuses[i] = s.status
	}
	e.mu.Unlock()

	if len(src) == 0 {
		return []SegmentSummary{}, false
	}
	summarized := len(src) > maxBuckets
	buckets := len(src)
	if buckets > maxBuckets {
		buckets = maxBuckets
	}
	out := make([]SegmentSummary, 0, buckets)
	for b := 0; b < buckets; b++ {
		sIdx := (b * len(src)) / buckets
		eIdx := ((b + 1) * len(src)) / buckets
		if eIdx <= sIdx {
			eIdx = sIdx + 1
		}
		first := src[sIdx]
		last := src[eIdx-1]
		var done, totalLen, spd int64
		allDone := true
		anyDl := false
		for i := sIdx; i < eIdx; i++ {
			s := src[i]
			en := s.end.Load()
			cur := s.current.Load()
			if en >= s.start {
				totalLen += (en - s.start + 1)
			}
			done += maxInt64(0, cur-s.start)
			if statuses[i] != "completed" {
				allDone = false
			}
			if statuses[i] == "downloading" {
				anyDl = true
				spd += s.speedBps.Load()
			}
		}
		segEnd := last.end.Load()
		segCur := first.start + done
		st := "pending"
		if allDone {
			st = "completed"
			if segEnd >= first.start {
				segCur = segEnd + 1
			}
		} else if anyDl {
			st = "downloading"
		}
		prog := 100
		if totalLen > 0 {
			prog = int(minInt64(100, (done*100)/totalLen))
		}
		out = append(out, SegmentSummary{
			ID:       b,
			Start:    first.start,
			Current:  segCur,
			End:      segEnd,
			Status:   st,
			SpeedBps: spd,
			Progress: prog,
		})
	}
	return out, summarized
}

// startInitialRequest opens Connection #1 with `Range: bytes=0-` (Zero-Startup-Tax IDM model).
// Returns the live response and its per-request cancel func so the stall watchdog can interrupt blocked body reads.
func (e *TurboEngine) startInitialRequest() (*http.Response, int64, context.CancelFunc, bool, error) {
	target := e.finalURL
	useRange := true
	for attempt := 0; attempt <= 3; attempt++ {
		if e.ctx.Err() != nil {
			return nil, 0, nil, false, e.ctx.Err()
		}
		reqCtx, reqCancel := context.WithCancel(e.ctx)
		req, err := e.buildRequest(reqCtx, target, 0, -1, useRange, false)
		if err != nil {
			reqCancel()
			return nil, 0, nil, false, err
		}
		resp, err := e.clients[0].Do(req)
		if err != nil {
			reqCancel()
			if attempt < 2 && e.ctx.Err() == nil {
				time.Sleep(time.Duration(200*(attempt+1)) * time.Millisecond)
				continue
			}
			return nil, 0, nil, false, err
		}

		if (resp.StatusCode == 429 || resp.StatusCode == 503) && attempt < 3 {
			wait := parseRetryAfter(resp.Header.Get("Retry-After"), attempt)
			_, _ = io.CopyN(io.Discard, resp.Body, 4096)
			_ = resp.Body.Close()
			reqCancel()
			t := time.NewTimer(wait)
			select {
			case <-e.ctx.Done():
				t.Stop()
				return nil, 0, nil, false, e.ctx.Err()
			case <-t.C:
			}
			continue
		}

		// Handle 416 Range Not Satisfiable (e.g. 0-byte file or strict server) by retrying once without Range.
		if resp.StatusCode == 416 && useRange {
			_, _ = io.CopyN(io.Discard, resp.Body, 4096)
			_ = resp.Body.Close()
			reqCancel()
			useRange = false
			continue
		}

		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			code := resp.StatusCode
			msg := resp.Status
			_, _ = io.CopyN(io.Discard, resp.Body, 4096)
			_ = resp.Body.Close()
			reqCancel()
			e.mu.Lock()
			e.fatalStatusCode = code
			e.mu.Unlock()
			return nil, 0, nil, false, fmt.Errorf("HTTP Error %d (%s)", code, msg)
		}

		ct := strings.ToLower(resp.Header.Get("Content-Type"))
		finalU := resp.Request.URL.String()
		if strings.Contains(ct, "mpegurl") || strings.HasSuffix(strings.ToLower(resp.Request.URL.Path), ".m3u8") {
			_ = resp.Body.Close()
			reqCancel()
			return nil, 0, nil, true, errors.New("hls-manifest")
		}
		if resp.StatusCode == 200 && strings.Contains(ct, "text/html") {
			_ = resp.Body.Close()
			reqCancel()
			return nil, 0, nil, true, errors.New("html-landing")
		}

		e.finalURL = finalU
		e.protocol = resp.Proto
		e.etag = resp.Header.Get("ETag")
		e.lastModified = resp.Header.Get("Last-Modified")
		e.mimeType = resp.Header.Get("Content-Type")
		if e.mimeType == "" {
			e.mimeType = "application/octet-stream"
		}
		srv := resp.Header.Get("Server")
		if srv == "" {
			srv = resp.Header.Get("Via")
		}
		if srv == "" {
			srv = "CDN"
		}
		e.serverHeader = fmt.Sprintf("%s (Native Turbo %s)", srv, resp.Proto)

		if fn := parseContentDispositionFilename(resp.Header.Get("Content-Disposition")); fn != "" && (e.fileName == "" || isGenericName(e.fileName)) {
			e.fileName = fn
		}

		var wireEnd int64 = -1
		if resp.StatusCode == 206 {
			_, endPos, total, ok := e.validate206(resp.Header.Get("Content-Range"), 0, -1, true)
			if ok && total > 0 {
				e.acceptRanges = true
				e.probeTotalBytes = total
				e.totalBytes = total
				wireEnd = endPos
			} else if resp.ContentLength > 0 {
				e.acceptRanges = false
				e.totalBytes = resp.ContentLength
				wireEnd = resp.ContentLength - 1
			}
		} else {
			e.acceptRanges = strings.EqualFold(resp.Header.Get("Accept-Ranges"), "bytes") && resp.ContentLength > 0
			if resp.ContentLength >= 0 {
				e.probeTotalBytes = resp.ContentLength
				e.totalBytes = resp.ContentLength
				wireEnd = resp.ContentLength - 1
			}
		}

		if e.cfg.MaxBytesLimit > 0 && e.totalBytes > e.cfg.MaxBytesLimit {
			e.totalBytes = e.cfg.MaxBytesLimit
		}
		return resp, wireEnd, reqCancel, false, nil
	}
	return nil, 0, nil, false, errors.New("initial request retries exhausted")
}

func (e *TurboEngine) consumeStream(seg *Segment, resp *http.Response, wireEnd int64) error {
	defer func() {
		if resp != nil && resp.Body != nil {
			_ = resp.Body.Close()
		}
	}()

	bufPtr := e.bufPool.Get().(*[]byte)
	defer e.bufPool.Put(bufPtr)
	readBuf := *bufPtr

	// 1 MB write-coalescing buffer drastically minimizes Windows WriteAt lock overhead.
	coalesce := make([]byte, 0, writeCoalesceSize)
	coalesceOff := seg.current.Load()

	flushCoalesce := func() error {
		if len(coalesce) == 0 {
			return nil
		}
		e.mu.Lock()
		f := e.file
		e.mu.Unlock()
		if f == nil {
			return errors.New("file handle closed")
		}
		written := 0
		for written < len(coalesce) {
			n, werr := f.WriteAt(coalesce[written:], coalesceOff+int64(written))
			if werr != nil {
				return fmt.Errorf("%w at %d: %v", errDiskWrite, coalesceOff+int64(written), werr)
			}
			if n <= 0 {
				return fmt.Errorf("%w: short zero-byte write", errDiskWrite)
			}
			written += n
		}
		newCommitted := coalesceOff + int64(len(coalesce))
		seg.committed.Store(newCommitted)
		coalesceOff = newCommitted
		coalesce = coalesce[:0]
		return nil
	}

	for {
		if e.ctx.Err() != nil {
			_ = flushCoalesce()
			return e.ctx.Err()
		}
		curEnd := seg.end.Load()
		curPos := seg.current.Load()
		if curEnd >= 0 && curPos > curEnd {
			if err := flushCoalesce(); err != nil {
				return err
			}
			return nil
		}

		maxRead := len(readBuf)
		if curEnd >= 0 {
			rem := curEnd - curPos + 1
			if rem < int64(maxRead) {
				maxRead = int(rem)
			}
		}

		n, rerr := resp.Body.Read(readBuf[:maxRead])
		if n > 0 {
			// Re-check atomic seg.end AFTER Read() in case another worker stole a suffix while blocked in Read()!
			curEnd = seg.end.Load()
			curPos = seg.current.Load()
			usable := n
			if curEnd >= 0 {
				allowed := curEnd - curPos + 1
				if allowed <= 0 {
					if err := flushCoalesce(); err != nil {
						return err
					}
					return nil
				}
				if int64(usable) > allowed {
					usable = int(allowed)
				}
			}

			if e.limiter.IsLimited() {
				if lerr := e.limiter.Wait(e.ctx, usable); lerr != nil {
					_ = flushCoalesce()
					return lerr
				}
			}

			coalesce = append(coalesce, readBuf[:usable]...)
			seg.current.Add(int64(usable))
			seg.bytesWin.Add(int64(usable))
			seg.lastDataMs.Store(time.Now().UnixMilli())
			e.downloadedBytes.Add(int64(usable))

			if len(coalesce) >= writeCoalesceSize {
				if err := flushCoalesce(); err != nil {
					return err
				}
			}

			// If we reached a shortened boundary (seg.end < wireEnd), close immediately to stop server streaming.
			if curEnd >= 0 && seg.current.Load() > curEnd {
				if err := flushCoalesce(); err != nil {
					return err
				}
				return nil
			}
		}

		if rerr != nil {
			if err := flushCoalesce(); err != nil {
				return err
			}
			if errors.Is(rerr, io.EOF) {
				curEnd = seg.end.Load()
				if curEnd < 0 || seg.current.Load() > curEnd {
					return nil
				}
				return errors.New("stream ended prematurely")
			}
			return rerr
		}
	}
}

func (e *TurboEngine) runWorkerLoop(slot int, preOpenedSeg *Segment, preOpenedResp *http.Response, preWireEnd int64, preCancel context.CancelFunc) {
	defer e.wg.Done()
	client := e.clients[slot%len(e.clients)]

	if preOpenedSeg != nil && preOpenedResp != nil {
		e.executeAssignedSegment(slot, client, preOpenedSeg, preOpenedResp, preWireEnd, preCancel)
	}

	for {
		if e.ctx.Err() != nil {
			return
		}
		seg := e.claimNextSegment()
		if seg == nil {
			// Never terminate idle workers prematurely while other segments are still downloading:
			// keep the fleet ready to steal tail stragglers or resume after rate-limit cooldown!
			e.mu.Lock()
			rlUntil := e.rateLimitUntilMs
			hasUnfinished := false
			for _, s := range e.segments {
				if s.status == "pending" || s.status == "downloading" {
					hasUnfinished = true
					break
				}
			}
			fatal := e.fatalErr != nil
			e.mu.Unlock()
			if !hasUnfinished || fatal {
				return
			}
			wait := 80 * time.Millisecond
			if rlUntil > time.Now().UnixMilli() {
				w := time.Duration(rlUntil-time.Now().UnixMilli()) * time.Millisecond
				if w > wait {
					wait = w
				}
				if wait > 1500*time.Millisecond {
					wait = 1500 * time.Millisecond
				}
			}
			t := time.NewTimer(wait)
			select {
			case <-e.ctx.Done():
				t.Stop()
				return
			case <-t.C:
				continue
			}
		}
		e.executeAssignedSegment(slot, client, seg, nil, -1, nil)
	}
}

func (e *TurboEngine) executeAssignedSegment(slot int, client *http.Client, seg *Segment, preResp *http.Response, preWireEnd int64, preCancel context.CancelFunc) {
	wCtx, wCancel := context.WithCancel(e.ctx)
	cancelAll := func() {
		wCancel()
		if preCancel != nil {
			preCancel()
		}
	}
	e.mu.Lock()
	seg.cancelFn = cancelAll
	seg.lastDataMs.Store(time.Now().UnixMilli())
	e.mu.Unlock()
	defer func() {
		cancelAll()
		e.mu.Lock()
		seg.cancelFn = nil
		e.mu.Unlock()
	}()

	var err error
	if preResp != nil {
		err = e.consumeStream(seg, preResp, preWireEnd)
	} else {
		// Ensure seg.current aligns with durable seg.committed before retrying/starting a range.
		curStart := seg.committed.Load()
		if curStart < seg.start {
			curStart = seg.start
		}
		prevCur := seg.current.Swap(curStart)
		if prevCur > curStart {
			e.downloadedBytes.Add(-(prevCur - curStart))
		}
		curEnd := seg.end.Load()
		if curEnd >= 0 && curStart > curEnd {
			e.finishSegment(seg, nil, 0, 0)
			return
		}
		var req *http.Request
		reqStart, reqEnd := curStart, curEnd
		if !e.acceptRanges {
			reqStart, reqEnd = 0, -1
		}
		req, err = e.buildRequest(wCtx, e.finalURL, reqStart, reqEnd, false, e.acceptRanges)
		if err == nil {
			var resp *http.Response
			resp, err = client.Do(req)
			if err == nil {
				if resp.StatusCode == 429 || resp.StatusCode == 503 {
					wait := parseRetryAfter(resp.Header.Get("Retry-After"), seg.retries)
					code := resp.StatusCode
					_, _ = io.CopyN(io.Discard, resp.Body, 4096)
					_ = resp.Body.Close()
					e.finishSegment(seg, fmt.Errorf("HTTP %d", code), code, wait)
					return
				}
				if e.acceptRanges && curEnd >= curStart {
					if resp.StatusCode != 206 {
						code := resp.StatusCode
						_, _ = io.CopyN(io.Discard, resp.Body, 4096)
						_ = resp.Body.Close()
						e.finishSegment(seg, fmt.Errorf("%w: HTTP %d (expected 206)", errFatalRange, code), code, 0)
						return
					}
					if _, _, _, ok := e.validate206(resp.Header.Get("Content-Range"), curStart, curEnd, false); !ok {
						cr := resp.Header.Get("Content-Range")
						_, _ = io.CopyN(io.Discard, resp.Body, 4096)
						_ = resp.Body.Close()
						e.finishSegment(seg, fmt.Errorf("%w: invalid Content-Range: %s", errFatalRange, cr), 206, 0)
						return
					}
				} else if resp.StatusCode < 200 || resp.StatusCode >= 300 {
					code := resp.StatusCode
					_, _ = io.CopyN(io.Discard, resp.Body, 4096)
					_ = resp.Body.Close()
					e.finishSegment(seg, fmt.Errorf("HTTP %d", code), code, 0)
					return
				} else if !e.acceptRanges {
					// Non-range HTTP 200 retry ALWAYS restarts from byte 0 and truncates partial disk bytes to prevent corruption.
					seg.current.Store(0)
					seg.committed.Store(0)
					e.downloadedBytes.Store(0)
					if e.file != nil {
						_ = e.file.Truncate(0)
					}
				}
				err = e.consumeStream(seg, resp, curEnd)
			}
		}
	}

	e.finishSegment(seg, err, 0, 0)
}

func (e *TurboEngine) claimNextSegment() *Segment {
	e.mu.Lock()
	defer e.mu.Unlock()

	if e.ctx.Err() != nil || e.fatalErr != nil {
		return nil
	}
	nowMs := time.Now().UnixMilli()
	if nowMs < e.rateLimitUntilMs {
		return nil
	}
	if e.activeWorkers >= e.effectiveConns {
		return nil
	}

	// 1. Prefer any pending segment first.
	for _, s := range e.segments {
		if s.status == "pending" {
			s.status = "downloading"
			s.lastDataMs.Store(nowMs)
			e.activeWorkers++
			return s
		}
	}

	// 2. Smart ETA-Weighted Work-Stealing:
	//    Keep all slots fed whenever a donor has >= 0.45s of work left (so splitting beats letting donor finish alone),
	//    while never assassinating fast sockets that are already within < 0.45s of finishing!
	if !e.acceptRanges || e.totalBytes <= 0 || len(e.segments) >= 1024 {
		return nil
	}
	dl := e.downloadedBytes.Load()
	remTotal := e.totalBytes - dl
	// Dual-guarded Tail Zone: BOTH >= 85% downloaded AND <= 32MB remaining.
	inTailZone := (float64(dl)/float64(e.totalBytes) >= 0.85) && (remTotal <= 32*1024*1024)

	minSplit := int64(512 * 1024)
	if e.totalBytes > 256*1024*1024 && !inTailZone {
		minSplit = 2 * 1024 * 1024
	} else if inTailZone {
		minSplit = 128 * 1024
	}

	var donor *Segment
	var bestScore float64 = -1
	var donorRem int64
	for _, s := range e.segments {
		if s.status != "downloading" {
			continue
		}
		cur := s.current.Load()
		en := s.end.Load()
		rem := en - cur + 1
		if rem < minSplit*2 {
			continue
		}
		spd := s.speedBps.Load()
		// If donor is already flying fast and will finish in < 450ms, do NOT kill its warm socket!
		if spd > 0 {
			etaSec := float64(rem) / float64(spd)
			if !inTailZone && etaSec < 0.45 {
				continue
			}
			if inTailZone && etaSec < 0.25 {
				continue
			}
		}
		effSpd := float64(maxInt64(64*1024, spd))
		score := float64(rem) / effSpd
		if score > bestScore {
			bestScore = score
			donor = s
			donorRem = rem
		}
	}

	if donor == nil || donorRem < minSplit*2 {
		return nil
	}

	cur := donor.current.Load()
	oldEnd := donor.end.Load()
	rem := oldEnd - cur + 1
	if rem < minSplit*2 {
		return nil
	}
	newStart := cur + rem/2
	if !donor.end.CompareAndSwap(oldEnd, newStart-1) {
		return nil
	}

	newSeg := &Segment{
		id:     e.nextSegID,
		start:  newStart,
		status: "downloading",
	}
	e.nextSegID++
	newSeg.current.Store(newStart)
	newSeg.committed.Store(newStart)
	newSeg.end.Store(oldEnd)
	newSeg.lastDataMs.Store(nowMs)
	e.segments = append(e.segments, newSeg)
	e.activeWorkers++
	e.stealCount.Add(1)
	return newSeg
}

func (e *TurboEngine) finishSegment(seg *Segment, err error, statusCode int, retryAfter time.Duration) {
	e.mu.Lock()
	if e.activeWorkers > 0 {
		e.activeWorkers--
	}
	if e.ctx.Err() != nil {
		if seg.status == "downloading" {
			seg.status = "pending"
		}
		seg.speedBps.Store(0)
		e.mu.Unlock()
		return
	}

	curEnd := seg.end.Load()
	committedPos := seg.committed.Load()
	// Strict durability check: ONLY mark completed when err == nil AND durable committed bytes passed curEnd.
	if err == nil && (curEnd < 0 || committedPos > curEnd) {
		seg.status = "completed"
		seg.speedBps.Store(0)
		seg.retries = 0
		seg.slowTicks = 0
		e.mu.Unlock()
		return
	}
	if err == nil {
		err = errors.New("segment ended with uncommitted bytes")
	}

	// Failure path: rewind uncommitted bytes and decide retry vs fatal.
	seg.speedBps.Store(0)
	seg.retries++
	isRateLimit := statusCode == 429 || statusCode == 503
	if isRateLimit {
		e.lastCongestionMs = time.Now().UnixMilli()
		floor := minInt(8, e.targetConns)
		if floor < 1 {
			floor = 1
		}
		e.effectiveConns = maxInt(floor, e.effectiveConns/2)
		if retryAfter <= 0 {
			retryAfter = time.Second
		}
		until := time.Now().Add(retryAfter).UnixMilli()
		if until > e.rateLimitUntilMs {
			e.rateLimitUntilMs = until
		}
	}

	maxRetries := 20
	if isRateLimit {
		maxRetries = 35
	}
	if errors.Is(err, errDiskWrite) {
		maxRetries = 0
	} else if errors.Is(err, errFatalRange) {
		maxRetries = maxInt(0, len(e.dialer.getRecordedIPs())-1)
	} else if statusCode == 401 || statusCode == 403 || statusCode == 404 || statusCode == 410 {
		// Auth/expired/not-found errors should fail promptly so expired-link refresh can fire immediately.
		maxRetries = 1
	}

	if seg.retries > maxRetries {
		if e.fatalErr == nil {
			e.fatalErr = fmt.Errorf("Segment #%d failed: %v", seg.id, err)
			e.fatalStatusCode = statusCode
		}
		seg.status = "error"
		e.mu.Unlock()
		e.cancelCtx()
		return
	}

	seg.status = "pending"
	e.mu.Unlock()

	backoff := retryAfter
	if backoff <= 0 {
		backoff = time.Duration(minInt(2000, 150*seg.retries)) * time.Millisecond
	}
	t := time.NewTimer(backoff)
	select {
	case <-e.ctx.Done():
		t.Stop()
	case <-t.C:
	}
}

func (e *TurboEngine) startTelemetryAndWatchdog() func() {
	stopCh := make(chan struct{})
	var twg sync.WaitGroup
	twg.Add(1)
	go func() {
		defer twg.Done()
		ticker := time.NewTicker(250 * time.Millisecond)
		defer ticker.Stop()

		const maxSamples = 6 // Snappy 1.5s sliding window (like IDM!)
		samples := make([]speedSample, 0, maxSamples)
		lastTime := time.Now()
		lastBytes := e.downloadedBytes.Load()
		var etaEwma float64
		tickCount := 0

		for {
			select {
			case <-stopCh:
				return
			case <-e.ctx.Done():
				return
			case now := <-ticker.C:
				tickCount++
				dt := now.Sub(lastTime).Seconds()
				if dt < 0.05 {
					dt = 0.05
				}
				curBytes := e.downloadedBytes.Load()
				dBytes := maxInt64(0, curBytes-lastBytes)
				instBps := int64(float64(dBytes) / dt)

				samples = append(samples, speedSample{bytes: dBytes, dt: dt})
				if len(samples) > maxSamples {
					samples = samples[1:]
				}
				var winBytes int64
				var winDt float64
				for _, s := range samples {
					winBytes += s.bytes
					winDt += s.dt
				}
				winBps := instBps
				if winDt > 0 {
					winBps = int64(float64(winBytes) / winDt)
				}
				curSpd := instBps
				if len(samples) >= 2 {
					curSpd = int64(float64(winBps)*0.60 + float64(instBps)*0.40)
				}
				e.currentSpeedBps.Store(curSpd)
				if curSpd > e.peakSpeedBps.Load() {
					e.peakSpeedBps.Store(curSpd)
				}

				if curSpd > 0 {
					if etaEwma > 0 {
						etaEwma = etaEwma*0.75 + float64(curSpd)*0.25
					} else {
						etaEwma = float64(curSpd)
					}
				}
				var etaPtr *int64
				if e.totalBytes > 0 && etaEwma > 0 {
					rem := maxInt64(0, e.totalBytes-curBytes)
					v := int64(math.Ceil(float64(rem) / etaEwma))
					etaPtr = &v
				}

				// Update per-segment speeds + Wi-Fi-safe 6.0s silent stall recycle (skip if rate-limited!).
				nowMs := now.UnixMilli()
				isLimited := e.limiter.IsLimited()
				e.mu.Lock()
				for _, s := range e.segments {
					if s.status == "downloading" {
						bw := s.bytesWin.Swap(0)
						segInst := int64(float64(bw) / dt)
						prevSpd := s.speedBps.Load()
						if prevSpd > 0 {
							s.speedBps.Store(int64(float64(prevSpd)*0.55 + float64(segInst)*0.45))
						} else {
							s.speedBps.Store(segInst)
						}
						if isLimited {
							s.lastDataMs.Store(nowMs)
							continue
						}
						idleMs := nowMs - s.lastDataMs.Load()
						en := s.end.Load()
						rem := int64(1)
						if en >= 0 {
							rem = en - s.current.Load() + 1
						}
						// Faster recovery in final tail sprint (<= 16MB left and >= 90% done): recycle silent straggler after 2.2s,
						// while keeping calm 6.0s Wi-Fi-safe tolerance during main body transfer.
						inFinalTail := e.totalBytes > 0 && (float64(curBytes)/float64(e.totalBytes) >= 0.90) && ((e.totalBytes - curBytes) <= 16*1024*1024)
						stallThresholdMs := int64(6000)
						if inFinalTail {
							stallThresholdMs = 2200
						}
						if idleMs > stallThresholdMs && rem > 0 && s.cancelFn != nil {
							s.lastDataMs.Store(nowMs)
							e.recycleCount.Add(1)
							s.cancelFn()
						}
					} else {
						s.speedBps.Store(0)
						s.bytesWin.Store(0)
					}
				}
				// AIMD recovery (+2 connections every 5s of clean streaming)
				if e.effectiveConns < e.targetConns && nowMs >= e.rateLimitUntilMs {
					if nowMs-e.lastCongestionMs >= 5000 && nowMs-e.lastAimdStepMs >= 5000 {
						e.lastAimdStepMs = nowMs
						e.effectiveConns = minInt(e.targetConns, e.effectiveConns+2)
					}
				}
				e.mu.Unlock()

				segs, summarized := e.summarizeSegments(64)
				elapsed := e.priorElapsedMs + time.Since(e.startTime).Milliseconds()
				e.emitter.EmitProgress(OutEvent{
					Type:               "progress",
					DownloadedBytes:    curBytes,
					TotalBytes:         e.totalBytes,
					CurrentSpeedBps:    curSpd,
					PeakSpeedBps:       e.peakSpeedBps.Load(),
					EtaSeconds:         etaPtr,
					ElapsedMs:          elapsed,
					StealCount:         e.stealCount.Load(),
					RecycleCount:       e.recycleCount.Load(),
					CdnIPs:             e.dialer.getRecordedIPs(),
					Protocol:           e.protocol,
					Segments:           segs,
					SegmentsSummarized: summarized,
				})

				// Persist .hyper.json every 2.5 seconds (10 ticks) WITH target file sync so journal never leads durable disk data.
				if tickCount%10 == 0 {
					e.saveJournal(true, false)
				}

				lastTime = now
				lastBytes = curBytes
			}
		}
	}()
	return func() {
		close(stopCh)
		twg.Wait()
	}
}

func (e *TurboEngine) Run() int {
	// 1. Open Connection #1 immediately with `Range: bytes=0-` (Zero-Startup-Tax!)
	resp0, wireEnd0, cancel0, shouldFallback, err := e.startInitialRequest()
	if err != nil {
		if shouldFallback {
			e.emitter.EmitCritical(OutEvent{Type: "fallback", Reason: err.Error()})
			return 0
		}
		if e.ctx.Err() != nil {
			return 0
		}
		e.mu.Lock()
		code := e.fatalStatusCode
		e.mu.Unlock()
		e.emitter.EmitCritical(OutEvent{Type: "error", Error: err.Error(), StatusCode: code})
		return 1
	}

	e.fileName = sanitizeFileName(e.fileName)
	if e.fileName == "" {
		if u, uerr := url.Parse(e.finalURL); uerr == nil {
			base := sanitizeFileName(filepath.Base(u.Path))
			if base != "" {
				e.fileName = base
			}
		}
		if e.fileName == "" {
			e.fileName = fmt.Sprintf("download_%d.bin", time.Now().UnixMilli())
		}
	}

	explicitPath := e.filePath != ""
	if !explicitPath {
		if err := os.MkdirAll(e.cfg.SaveDir, 0o755); err != nil {
			_ = resp0.Body.Close()
			if cancel0 != nil {
				cancel0()
			}
			e.emitter.EmitCritical(OutEvent{Type: "error", Error: err.Error()})
			return 1
		}
		cand := filepath.Join(e.cfg.SaveDir, e.fileName)
		if !ensureInsideDir(e.cfg.SaveDir, cand) {
			_ = resp0.Body.Close()
			if cancel0 != nil {
				cancel0()
			}
			e.emitter.EmitCritical(OutEvent{Type: "error", Error: "invalid output filename outside save directory"})
			return 1
		}
		e.filePath = cand
		e.stateFilePath = e.filePath + ".hyper.json"
	} else {
		if e.stateFilePath == "" {
			e.stateFilePath = e.filePath + ".hyper.json"
		}
		if err := os.MkdirAll(filepath.Dir(e.filePath), 0o755); err != nil {
			_ = resp0.Body.Close()
			if cancel0 != nil {
				cancel0()
			}
			e.emitter.EmitCritical(OutEvent{Type: "error", Error: err.Error()})
			return 1
		}
	}

	resumed := e.tryLoadJournal()
	if resumed {
		// Resuming existing segments from disk: close Conn #1 cleanly and open target in r+ mode.
		_ = resp0.Body.Close()
		if cancel0 != nil {
			cancel0()
			cancel0 = nil
		}
		resp0 = nil
		// Check if already 100% completed on disk!
		allDone := len(e.segments) > 0
		for _, s := range e.segments {
			if s.status != "completed" {
				allDone = false
				break
			}
		}
		if allDone {
			e.emitter.EmitCritical(OutEvent{
				Type:            "completed",
				FinalURL:        e.finalURL,
				FileName:        e.fileName,
				FilePath:        e.filePath,
				TotalBytes:      e.totalBytes,
				DownloadedBytes: e.totalBytes,
				AcceptRanges:    e.acceptRanges,
				ETag:            e.etag,
				LastModified:    e.lastModified,
				Protocol:        e.protocol,
				ElapsedMs:       e.priorElapsedMs,
				CdnIPs:          e.dialer.getRecordedIPs(),
			})
			return 0
		}
		f, ferr := openFileShared(e.filePath, false, false)
		if ferr != nil {
			e.emitter.EmitCritical(OutEvent{Type: "error", Error: ferr.Error()})
			return 1
		}
		e.file = f
	} else {
		e.initFreshSegments()
		var f *os.File
		var ferr error
		if explicitPath {
			f, ferr = openFileShared(e.filePath, true, true)
		} else {
			// Atomically claim a brand-new unique path (O_CREATE|O_EXCL / CREATE_NEW) to eliminate concurrent clobber races.
			var claimedPath string
			f, claimedPath, ferr = createUniqueFileShared(e.cfg.SaveDir, e.fileName, e.cfg.ReservedPaths)
			if ferr == nil {
				e.filePath = claimedPath
				e.fileName = filepath.Base(claimedPath)
				e.stateFilePath = claimedPath + ".hyper.json"
			}
		}
		if ferr != nil {
			_ = resp0.Body.Close()
			if cancel0 != nil {
				cancel0()
			}
			e.emitter.EmitCritical(OutEvent{Type: "error", Error: ferr.Error()})
			return 1
		}
		if e.totalBytes >= sparseThreshold {
			_ = setSparseFile(f) // Set FSCTL_SET_SPARSE BEFORE Truncate!
		}
		if e.totalBytes > 0 {
			if terr := f.Truncate(e.totalBytes); terr != nil {
				_ = f.Close()
				_ = resp0.Body.Close()
				if cancel0 != nil {
					cancel0()
				}
				e.emitter.EmitCritical(OutEvent{Type: "error", Error: fmt.Sprintf("preallocate failed: %v", terr)})
				return 1
			}
		}
		e.file = f
	}

	// Write initial journal marker immediately so local-folder sync never mistakes a preallocated file for completed.
	if e.acceptRanges && e.totalBytes > 0 {
		e.saveJournal(true, false)
	}

	e.startTime = time.Now()
	e.sessionStartBytes = e.downloadedBytes.Load()

	// Emit resolved metadata immediately to Node.js control plane.
	e.emitter.EmitCritical(OutEvent{
		Type:            "meta",
		FinalURL:        e.finalURL,
		FileName:        e.fileName,
		FilePath:        e.filePath,
		TotalBytes:      e.totalBytes,
		ProbeTotalBytes: e.probeTotalBytes,
		AcceptRanges:    e.acceptRanges,
		ETag:            e.etag,
		LastModified:    e.lastModified,
		MimeType:        e.mimeType,
		ServerHeader:    e.serverHeader,
		Protocol:        e.protocol,
		CdnIPs:          e.dialer.getRecordedIPs(),
	})

	stopTelemetry := e.startTelemetryAndWatchdog()

	// Launch Worker #0 with ALREADY-OPEN Conn #1 (if fresh), and Workers #1..(N-1) immediately in parallel!
	numWorkers := e.effectiveConns
	if numWorkers > len(e.segments) && !e.acceptRanges {
		numWorkers = 1
	}
	if numWorkers < 1 {
		numWorkers = 1
	}

	if resp0 != nil && len(e.segments) > 0 {
		e.mu.Lock()
		seg0 := e.segments[0]
		seg0.status = "downloading"
		e.activeWorkers++
		e.mu.Unlock()
		e.wg.Add(1)
		go e.runWorkerLoop(0, seg0, resp0, wireEnd0, cancel0)
		for i := 1; i < numWorkers; i++ {
			e.wg.Add(1)
			go e.runWorkerLoop(i, nil, nil, -1, nil)
		}
	} else {
		for i := 0; i < numWorkers; i++ {
			e.wg.Add(1)
			go e.runWorkerLoop(i, nil, nil, -1, nil)
		}
	}

	e.wg.Wait()
	stopTelemetry()
	e.closeTransports()

	// Always drain & sync file handle BEFORE publishing terminal event or releasing ownership!
	e.mu.Lock()
	paused := e.pausedRequested
	canceled := e.canceledRequested
	fErr := e.fatalErr
	fCode := e.fatalStatusCode
	f := e.file
	e.mu.Unlock()

	if paused {
		e.saveJournal(true, false)
		if f != nil {
			_ = f.Close()
			e.mu.Lock()
			e.file = nil
			e.mu.Unlock()
		}
		segs, summarized := e.summarizeSegments(64)
		elapsed := e.priorElapsedMs + time.Since(e.startTime).Milliseconds()
		e.emitter.EmitCritical(OutEvent{
			Type:               "paused",
			DownloadedBytes:    e.downloadedBytes.Load(),
			TotalBytes:         e.totalBytes,
			ElapsedMs:          elapsed,
			PeakSpeedBps:       e.peakSpeedBps.Load(),
			StealCount:         e.stealCount.Load(),
			RecycleCount:       e.recycleCount.Load(),
			Protocol:           e.protocol,
			CdnIPs:             e.dialer.getRecordedIPs(),
			Segments:           segs,
			SegmentsSummarized: summarized,
		})
		return 0
	}

	if canceled {
		if f != nil {
			_ = f.Close()
			e.mu.Lock()
			e.file = nil
			e.mu.Unlock()
		}
		e.emitter.EmitCritical(OutEvent{Type: "canceled"})
		return 0
	}

	if fErr != nil {
		e.saveJournal(true, false)
		if f != nil {
			_ = f.Close()
			e.mu.Lock()
			e.file = nil
			e.mu.Unlock()
		}
		e.emitter.EmitCritical(OutEvent{
			Type:       "error",
			Error:      fErr.Error(),
			StatusCode: fCode,
		})
		return 1
	}

	// Verify all segments completed cleanly.
	allCompleted := len(e.segments) > 0
	for _, s := range e.segments {
		if s.status != "completed" {
			allCompleted = false
			break
		}
	}
	if !allCompleted {
		e.saveJournal(true, false)
		if f != nil {
			_ = f.Close()
		}
		e.emitter.EmitCritical(OutEvent{Type: "error", Error: "download ended with incomplete segments"})
		return 1
	}

	if f != nil {
		if serr := f.Sync(); serr != nil {
			_ = f.Close()
			e.emitter.EmitCritical(OutEvent{Type: "error", Error: fmt.Sprintf("final disk sync failed: %v", serr)})
			return 1
		}
		if cerr := f.Close(); cerr != nil {
			e.emitter.EmitCritical(OutEvent{Type: "error", Error: fmt.Sprintf("final file close failed: %v", cerr)})
			return 1
		}
		e.mu.Lock()
		e.file = nil
		e.mu.Unlock()
	}

	if e.totalBytes <= 0 {
		e.totalBytes = e.downloadedBytes.Load()
	} else {
		e.downloadedBytes.Store(e.totalBytes)
	}

	sessionMs := time.Since(e.startTime).Milliseconds()
	totalElapsed := e.priorElapsedMs + sessionMs
	sessionBytes := maxInt64(0, e.downloadedBytes.Load()-e.sessionStartBytes)
	if sessionBytes > 0 {
		effSec := math.Max(0.05, float64(sessionMs)/1000.0)
		avgBps := int64(float64(sessionBytes) / effSec)
		if avgBps > e.peakSpeedBps.Load() {
			e.peakSpeedBps.Store(avgBps)
		}
	}

	if e.cfg.KeepStateOnComplete {
		e.saveJournal(false, true)
	} else {
		_ = os.Remove(e.stateFilePath)
		_ = os.Remove(e.stateFilePath + ".tmp")
	}

	segs, summarized := e.summarizeSegments(64)
	e.emitter.EmitCritical(OutEvent{
		Type:               "completed",
		FinalURL:           e.finalURL,
		FileName:           e.fileName,
		FilePath:           e.filePath,
		TotalBytes:         e.totalBytes,
		ProbeTotalBytes:    e.probeTotalBytes,
		DownloadedBytes:    e.downloadedBytes.Load(),
		AcceptRanges:       e.acceptRanges,
		ETag:               e.etag,
		LastModified:       e.lastModified,
		MimeType:           e.mimeType,
		ServerHeader:       e.serverHeader,
		Protocol:           e.protocol,
		PeakSpeedBps:       e.peakSpeedBps.Load(),
		ElapsedMs:          totalElapsed,
		StealCount:         e.stealCount.Load(),
		RecycleCount:       e.recycleCount.Load(),
		CdnIPs:             e.dialer.getRecordedIPs(),
		Segments:           segs,
		SegmentsSummarized: summarized,
	})
	return 0
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}
func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}
func maxInt64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}
func minInt64(a, b int64) int64 {
	if a < b {
		return a
	}
	return b
}

func main() {
	for _, arg := range os.Args[1:] {
		if arg == "--version" || arg == "-v" {
			fmt.Printf("duytai-turbo v%s proto=%d\n", turboAppVersion, turboProtoVersion)
			return
		}
	}

	emitter := newEmitter()
	emitter.EmitCritical(OutEvent{
		Type:    "hello",
		Proto:   turboProtoVersion,
		Version: turboAppVersion,
	})

	reader := bufio.NewReaderSize(os.Stdin, 256*1024)
	firstLine, err := reader.ReadBytes('\n')
	if err != nil && len(firstLine) == 0 {
		emitter.EmitCritical(OutEvent{Type: "error", Error: "missing start config on stdin"})
		emitter.Close()
		os.Exit(1)
	}

	var cfg StartConfig
	if err := json.Unmarshal(firstLine, &cfg); err != nil {
		emitter.EmitCritical(OutEvent{Type: "error", Error: fmt.Sprintf("invalid start config JSON: %v", err)})
		emitter.Close()
		os.Exit(1)
	}
	if !strings.HasPrefix(strings.ToLower(strings.TrimSpace(cfg.URL)), "http://") &&
		!strings.HasPrefix(strings.ToLower(strings.TrimSpace(cfg.URL)), "https://") {
		emitter.EmitCritical(OutEvent{Type: "error", Error: "invalid URL scheme"})
		emitter.Close()
		os.Exit(1)
	}

	eng := newTurboEngine(cfg, emitter)

	// Continuous stdin control listener + parent-death EOF guard.
	go func() {
		for {
			line, rerr := reader.ReadBytes('\n')
			trimmed := strings.TrimSpace(string(line))
			if trimmed != "" {
				var cmd ControlCommand
				if json.Unmarshal([]byte(trimmed), &cmd) == nil {
					switch strings.ToLower(cmd.Cmd) {
					case "limit":
						eng.limiter.SetLimit(cmd.Bps)
					case "pause":
						eng.mu.Lock()
						eng.pausedRequested = true
						eng.mu.Unlock()
						eng.cancelCtx()
						return
					case "cancel":
						eng.mu.Lock()
						eng.canceledRequested = true
						eng.mu.Unlock()
						eng.cancelCtx()
						return
					}
				}
			}
			if rerr != nil {
				// Parent stdin closed (EOF) -> flush journal cleanly and exit (no orphan processes!).
				eng.mu.Lock()
				if !eng.canceledRequested {
					eng.pausedRequested = true
				}
				eng.mu.Unlock()
				eng.cancelCtx()
				return
			}
		}
	}()

	exitCode := eng.Run()
	emitter.Close()
	os.Exit(exitCode)
}
// [/VERIFIED-GOLDEN]
