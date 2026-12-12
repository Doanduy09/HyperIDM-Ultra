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
	"net/http/httptrace"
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
	turboAppVersion   = "7.9.6"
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
	AutoMax             bool              `json:"autoMax"`
	ConnectionBudget    int               `json:"connectionBudget"`
	MaxBytesLimit       int64             `json:"maxBytesLimit"`
	Headers             map[string]string `json:"headers"`
	HeadersOrigin       string            `json:"headersOrigin"`
	UserAgent           string            `json:"userAgent"`
	AllowInsecureTLS    bool              `json:"allowInsecureTls"`
	EnforceSafeURL      bool              `json:"enforceSafeUrl"`
	KeepStateOnComplete bool              `json:"keepStateOnComplete"`
	InitialLimitBps     int64             `json:"initialLimitBps"`
	ReservedPaths       []string          `json:"reservedPaths"`

	AutoStartConnections  int   `json:"autoStartConnections"`
	InitialOriginCooldown int64 `json:"initialOriginCooldown"`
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
	Type                 string           `json:"type"`
	Proto                int              `json:"proto,omitempty"`
	Version              string           `json:"version,omitempty"`
	FinalURL             string           `json:"finalUrl,omitempty"`
	FileName             string           `json:"fileName,omitempty"`
	FilePath             string           `json:"filePath,omitempty"`
	TotalBytes           int64            `json:"totalBytes,omitempty"`
	ProbeTotalBytes      int64            `json:"probeTotalBytes,omitempty"`
	DownloadedBytes      int64            `json:"downloadedBytes,omitempty"`
	AcceptRanges         bool             `json:"acceptRanges,omitempty"`
	ETag                 string           `json:"etag,omitempty"`
	LastModified         string           `json:"lastModified,omitempty"`
	MimeType             string           `json:"mimeType,omitempty"`
	ServerHeader         string           `json:"serverHeader,omitempty"`
	Protocol             string           `json:"protocol,omitempty"`
	CurrentSpeedBps      int64            `json:"currentSpeedBps,omitempty"`
	PeakSpeedBps         int64            `json:"peakSpeedBps,omitempty"`
	EtaSeconds           *int64           `json:"etaSeconds,omitempty"`
	ElapsedMs            int64            `json:"elapsedMs,omitempty"`
	StealCount           int64            `json:"stealCount,omitempty"`
	RecycleCount         int64            `json:"recycleCount,omitempty"`
	ActiveWorkers        int              `json:"activeWorkers,omitempty"`
	EffectiveConnections int              `json:"effectiveConnections,omitempty"`
	ConnectionReason     string           `json:"connectionReason,omitempty"`
	PeakActiveWorkers    int              `json:"peakActiveWorkers,omitempty"`
	ReusedConns          int64            `json:"reusedConns,omitempty"`
	HedgeWins            int64            `json:"hedgeWins,omitempty"`
	HedgeBytes           int64            `json:"hedgeBytes,omitempty"`
	CdnIPs               []string         `json:"cdnIps,omitempty"`
	Segments             []SegmentSummary `json:"segments,omitempty"`
	SegmentsSummarized   bool             `json:"segmentsSummarized,omitempty"`
	StatusCode           int              `json:"statusCode,omitempty"`
	Reason               string           `json:"reason,omitempty"`
	Error                string           `json:"error,omitempty"`

	AutoVerifiedConnections int  `json:"autoVerifiedConnections,omitempty"`
	AutoCongested           bool     `json:"autoCongested,omitempty"`
	CooldownUntil           int64    `json:"cooldownUntil,omitempty"`
	RetryEvents              int64   `json:"retryEvents,omitempty"`
	LastWriteMs              *float64 `json:"lastWriteMs,omitempty"`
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
	id           int
	start        int64
	boundMu      sync.Mutex // serializes donor current advance vs tail-split end shrink (zero overlap!)
	writeMu      sync.Mutex // serializes primary WriteAt flush vs hedge tail WriteAt (zero overwrite!)
	current      atomic.Int64
	committed    atomic.Int64
	end          atomic.Int64 // inclusive; -1 means unknown length
	status       string       // guarded by engine.mu ("pending" | "downloading" | "completing" | "completed" | "error")
	speedBps     atomic.Int64
	bytesWin     atomic.Int64
	lastDataMs   atomic.Int64
	retries      int
	slowTicks    int
	retryAfterMs int64
	attemptGen   uint64
	hedged       bool
	cancelFn     context.CancelFunc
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
	cond              *sync.Cond
	aborted           bool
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
	frontier          int64 // atomic-like unclaimed suffix start guarded by mu; [frontier .. totalBytes-1] is virgin
	chunkSize         int64 // bounded Keep-Alive work-queue chunk size
	nextSegID         int
	effectiveConns    int
	admittedConns     int
	targetConns       int
	connectionBudget  int
	connectionReason  string
	activeWorkers     int
	activeHedges      int
	rateLimitUntilMs  int64
	lastCongestionMs  int64
	lastAimdStepMs    int64
	pausedRequested   bool
	canceledRequested bool
	fatalErr          error
	fatalStatusCode   int

	autoVerifiedConnections int
	originCooldownUntil     int64
	retryEvents             atomic.Int64
	lastWriteMicros         atomic.Int64

	downloadedBytes   atomic.Int64
	sessionStartBytes int64
	startTime         time.Time
	priorElapsedMs    int64
	currentSpeedBps   atomic.Int64
	peakSpeedBps      atomic.Int64
	peakActiveWorkers atomic.Int64
	stealCount        atomic.Int64
	recycleCount      atomic.Int64
	reusedConns       atomic.Int64
	hedgeWins         atomic.Int64
	hedgeBytes        atomic.Int64
	slowWrites        atomic.Int64

	wg            sync.WaitGroup
	journalMu     sync.Mutex
	lastJournalAt time.Time
}

func newTurboEngine(cfg StartConfig, emitter *nonBlockingEmitter) *TurboEngine {
	if cfg.MaxConnections < 1 {
		cfg.MaxConnections = 128
	}
	if cfg.MaxConnections > 128 {
		cfg.MaxConnections = 128
	}
	if cfg.ConnectionBudget < 1 || cfg.ConnectionBudget > cfg.MaxConnections {
		cfg.ConnectionBudget = cfg.MaxConnections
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

	// Build K independent *http.Transport instances sharing a single TLS ClientSessionCache.
	// Up to 128 transports ensure every HTTP/1.1 worker owns a dedicated warm keep-alive socket,
	// while HTTP/2 workers share half the pool (2 multiplexed streams per TCP pipe) to cut cold TLS handshakes.
	poolSize := cfg.MaxConnections
	if poolSize > 128 {
		poolSize = 128
	}
	if poolSize < 1 {
		poolSize = 1
	}
	sessCache := tls.NewLRUClientSessionCache(512)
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
			MaxIdleConnsPerHost:   4,
			MaxConnsPerHost:       4,
			IdleConnTimeout:       45 * time.Second,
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
		cfg:              cfg,
		emitter:          emitter,
		dialer:           dialer,
		limiter:          newTokenBucket(cfg.InitialLimitBps),
		sessionCache:     sessCache,
		transports:       transports,
		clients:          clients,
		origHeaders:      origHeaders,
		initialOrigin:    initOrigin,
		ctx:              ctx,
		cancelCtx:        cancel,
		finalURL:         cfg.FinalURL,
		fileName:         cfg.FileName,
		filePath:         cfg.FilePath,
		stateFilePath:    cfg.StateFilePath,
		effectiveConns:   cfg.MaxConnections,
		admittedConns:    minInt(16, cfg.MaxConnections),
		targetConns:      cfg.MaxConnections,
		connectionBudget: cfg.ConnectionBudget,
	}
	e.cond = sync.NewCond(&e.mu)
	e.originCooldownUntil = cfg.InitialOriginCooldown
	if e.finalURL == "" {
		e.finalURL = cfg.URL
	}
	e.bufPool.New = func() any {
		b := make([]byte, readChunkSize)
		return &b
	}
	return e
}

// signalAbort marks aborted under lock, wakes every worker blocked on cond.Wait, and cancels I/O contexts.
func (e *TurboEngine) signalAbort() {
	e.mu.Lock()
	e.aborted = true
	e.cond.Broadcast()
	e.mu.Unlock()
	e.cancelCtx()
}

func (e *TurboEngine) clientForSlot(slot int) *http.Client {
	n := len(e.clients)
	if n == 0 {
		return nil
	}
	if strings.HasPrefix(e.protocol, "HTTP/2") && e.targetConns > 8 {
		// Multiplex 2 streams per physical TCP pipe on HTTP/2: cuts TLS handshakes in half while preserving high aggregate cwnd.
		h2Pool := maxInt(8, minInt(n, (e.targetConns+1)/2))
		return e.clients[slot%h2Pool]
	}
	return e.clients[slot%n]
}

func (e *TurboEngine) alternateClientForSlot(slot int) *http.Client {
	n := len(e.clients)
	if n <= 1 {
		return e.clients[0]
	}
	if strings.HasPrefix(e.protocol, "HTTP/2") && e.targetConns > 8 {
		h2Pool := maxInt(8, minInt(n, (e.targetConns+1)/2))
		return e.clients[(slot+h2Pool/2+1)%h2Pool]
	}
	return e.clients[(slot+n/2+1)%n]
}

func (e *TurboEngine) scheduleWakeAfter(d time.Duration) {
	if d <= 0 {
		return
	}
	time.AfterFunc(d, func() {
		e.mu.Lock()
		e.cond.Broadcast()
		e.mu.Unlock()
	})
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
	reContentRange      = regexp.MustCompile(`(?i)^bytes\s+(\d+)-(\d+)/(\d+|\*)$`)
	reFnStar            = regexp.MustCompile(`(?i)filename\*=(?:UTF-8|utf-8|ISO-8859-1|US-ASCII)?''"?([^";\r\n]+)"?`)
	reFnPlain           = regexp.MustCompile(`(?i)filename="?([^";\r\n]+)"?`)
	reBadNameChars      = regexp.MustCompile(`[<>:"/\\|?\x00-\x1F\x{202A}-\x{202E}\x{2066}-\x{2069}]`)
	reGenericName       = regexp.MustCompile(`(?i)^(?:(?:download|downloading|download_file|uc|export|file|attachment|index|videoplayback)(?:\.(?:bin|php|html?|aspx?|jsp|cgi|tmp))?|latest|release|releases|stable|beta|nightly|canary|insiders?|current|installer|setup|update|updates|get|fetch|redirect|asset|artifact|raw|blob|default)$`)
	reRealFileExt       = regexp.MustCompile(`(?i)^\.(?:[a-z][a-z0-9]{0,7}|7z|3gp|3g2|r\d{2,3}|\d{3})$`)
	reWinReservedStem   = regexp.MustCompile(`(?i)^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$`)
)

func isGenericName(name string) bool {
	base := strings.TrimSpace(filepath.Base(strings.ReplaceAll(name, "\\", "/")))
	if base == "" || base == "." || base == "/" {
		return true
	}
	return reGenericName.MatchString(base)
}

func hasRealFileExt(name string) bool {
	ext := filepath.Ext(strings.TrimSpace(name))
	if ext == "" {
		return false
	}
	return reRealFileExt.MatchString(ext)
}

func mimeToExt(contentType string) string {
	ct := strings.ToLower(strings.TrimSpace(contentType))
	if semi := strings.IndexByte(ct, ';'); semi >= 0 {
		ct = strings.TrimSpace(ct[:semi])
	}
	switch ct {
	case "application/x-msdos-program", "application/x-msdownload", "application/vnd.microsoft.portable-executable", "application/x-dosexec", "application/exe", "application/x-exe":
		return ".exe"
	case "application/x-msi", "application/msi":
		return ".msi"
	case "application/x-apple-diskimage":
		return ".dmg"
	case "application/vnd.android.package-archive":
		return ".apk"
	case "application/x-debian-package", "application/vnd.debian.binary-package":
		return ".deb"
	case "application/x-rpm":
		return ".rpm"
	case "application/zip", "application/x-zip-compressed":
		return ".zip"
	case "application/x-7z-compressed":
		return ".7z"
	case "application/x-rar-compressed", "application/vnd.rar":
		return ".rar"
	case "application/gzip", "application/x-gzip":
		return ".gz"
	case "application/x-xz":
		return ".xz"
	case "application/x-bzip2":
		return ".bz2"
	case "application/zstd":
		return ".zst"
	case "application/x-tar":
		return ".tar"
	case "application/x-iso9660-image":
		return ".iso"
	case "application/pdf":
		return ".pdf"
	case "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
		return ".docx"
	case "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":
		return ".xlsx"
	case "application/vnd.openxmlformats-officedocument.presentationml.presentation":
		return ".pptx"
	case "video/mp4":
		return ".mp4"
	case "video/x-matroska":
		return ".mkv"
	case "video/webm":
		return ".webm"
	case "video/quicktime":
		return ".mov"
	case "audio/mpeg":
		return ".mp3"
	case "audio/mp4":
		return ".m4a"
	case "audio/flac":
		return ".flac"
	case "audio/wav", "audio/x-wav":
		return ".wav"
	case "audio/ogg":
		return ".ogg"
	case "image/png":
		return ".png"
	case "image/jpeg":
		return ".jpg"
	case "image/gif":
		return ".gif"
	case "image/webp":
		return ".webp"
	case "image/svg+xml":
		return ".svg"
	case "image/avif":
		return ".avif"
	default:
		return ""
	}
}

func sanitizeFileName(name string) string {
	name = strings.TrimSpace(name)
	if name == "" {
		return ""
	}
	name = strings.ReplaceAll(name, "\\", "/")
	if idx := strings.LastIndexByte(name, '/'); idx >= 0 {
		name = name[idx+1:]
	}
	name = reBadNameChars.ReplaceAllString(name, "_")
	name = strings.TrimSpace(name)
	name = strings.TrimRight(name, ". ")
	// Reject dot-only components (".", "..", "...") that can escape saveDir via filepath.Join.
	if name == "" || strings.Trim(name, ". ") == "" {
		return ""
	}
	// Guard Windows reserved device names (CON, NUL, PRN, AUX, COM1-9, LPT1-9) even with extensions (e.g. CON.exe).
	stem := name
	if dot := strings.IndexByte(stem, '.'); dot >= 0 {
		stem = stem[:dot]
	}
	if reWinReservedStem.MatchString(strings.TrimSpace(stem)) {
		name = "_" + name
	}
	return name
}

func extractURLFileName(rawURL string) string {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return ""
	}
	q := u.Query()
	for _, key := range []string{"filename", "file", "name"} {
		if v := strings.TrimSpace(q.Get(key)); v != "" {
			if unesc, uerr := url.QueryUnescape(strings.ReplaceAll(v, "+", "%2B")); uerr == nil {
				v = unesc
			}
			if clean := sanitizeFileName(v); clean != "" && !isGenericName(clean) {
				return clean
			}
		}
	}
	rawPath := strings.TrimRight(u.Path, "/")
	if rawPath == "" {
		return ""
	}
	if idx := strings.LastIndexByte(rawPath, '/'); idx >= 0 {
		rawPath = rawPath[idx+1:]
	}
	if unesc, uerr := url.PathUnescape(rawPath); uerr == nil {
		rawPath = unesc
	}
	return sanitizeFileName(rawPath)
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

func (e *TurboEngine) waitForOrigin() error {
	for {
		e.mu.Lock()
		until := e.originCooldownUntil
		e.mu.Unlock()
		delay := time.Until(time.UnixMilli(until))
		if delay <= 0 {
			return nil
		}
		timer := time.NewTimer(delay)
		select {
		case <-e.ctx.Done():
			timer.Stop()
			return e.ctx.Err()
		case <-timer.C:
		}
	}
}

func (e *TurboEngine) lastWriteMs() *float64 {
	micros := e.lastWriteMicros.Load()
	if micros == 0 {
		return nil
	}
	ms := float64(micros) / 1000
	return &ms
}

func parseRetryAfter(val string, attempt int) time.Duration {
	fallback := time.Duration(500*(attempt+1)) * time.Millisecond
	val = strings.TrimSpace(val)
	if val == "" {
		return fallback
	}
	if sec, err := strconv.Atoi(val); err == nil && sec >= 0 {
		return time.Duration(minInt(sec, 2147483)) * time.Second
	}
	if t, err := http.ParseTime(val); err == nil {
		if d := time.Until(t); d > 0 {
			if d > 2147483647*time.Millisecond {
				return 2147483647 * time.Millisecond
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
		e.frontier = e.totalBytes
		e.chunkSize = computeChunkSize(e.totalBytes, e.targetConns, e.finalURL)
		// If the trailing pending segment is a large untouched virgin suffix, reclaim it into the bounded frontier work-queue!
		if e.acceptRanges && e.totalBytes > 0 && len(e.segments) > 0 {
			last := e.segments[len(e.segments)-1]
			if last.status == "pending" && last.committed.Load() == last.start && last.end.Load() == e.totalBytes-1 && (last.end.Load()-last.start+1) > e.chunkSize {
				e.frontier = last.start
				e.segments = e.segments[:len(e.segments)-1]
			}
		}
		e.downloadedBytes.Store(dl)
		return true
	}
	return false
}

// compactCompletedSegmentsLocked merges adjacent fully completed segments in-place (caller MUST hold e.mu).
// Keeps both RAM and .hyper.json bounded to O(activeWorkers) even on multi-GB files with thousands of chunks.
func (e *TurboEngine) compactCompletedSegmentsLocked() {
	if len(e.segments) < 2 {
		return
	}
	sort.Slice(e.segments, func(i, j int) bool { return e.segments[i].start < e.segments[j].start })
	out := make([]*Segment, 0, len(e.segments))
	for _, s := range e.segments {
		if len(out) > 0 {
			prev := out[len(out)-1]
			prevEnd := prev.end.Load()
			if prev.status == "completed" && s.status == "completed" && prevEnd >= prev.start && prevEnd+1 == s.start {
				newEnd := s.end.Load()
				prev.end.Store(newEnd)
				if newEnd >= prev.start {
					prev.current.Store(newEnd + 1)
					prev.committed.Store(newEnd + 1)
				}
				continue
			}
		}
		out = append(out, s)
	}
	e.segments = out
}

func computeChunkSize(totalBytes int64, targetConns int, finalURL string) int64 {
	if totalBytes <= 0 {
		return 1024 * 1024
	}
	if strings.Contains(strings.ToLower(finalURL), "googlevideo.com") && totalBytes > 4*1024*1024 {
		return maxInt64(2*1024*1024, minInt64(4*1024*1024, (totalBytes+1023)/1024))
	}
	conns := maxInt(1, targetConns)
	extreme := conns >= 128
	// Ensure >= 4 dynamic work-queue rotations per worker so fast pipes automatically out-pull slow ones without TCP teardown.
	fair := totalBytes / int64(conns*4)
	var minB, maxB int64
	switch {
	case totalBytes < 4*1024*1024:
		minB, maxB = 128*1024, 256*1024
	case totalBytes < 32*1024*1024:
		if extreme {
			minB, maxB = 128*1024, 512*1024
		} else {
			minB, maxB = 256*1024, 1024*1024
		}
	case totalBytes < 256*1024*1024:
		if extreme {
			minB, maxB = 256*1024, 1024*1024
		} else {
			minB, maxB = 512*1024, 2*1024*1024
		}
	case totalBytes < 2*1024*1024*1024:
		if extreme {
			minB, maxB = 512*1024, 2*1024*1024
		} else {
			minB, maxB = 1024*1024, 4*1024*1024
		}
	default:
		minB, maxB = 4*1024*1024, 8*1024*1024
	}
	sz := maxInt64(minB, minInt64(maxB, fair))
	// Align to 64 KB boundary for clean NVMe page alignment.
	const align = 64 * 1024
	sz = ((sz + align - 1) / align) * align
	return maxInt64(minB, sz)
}

func (e *TurboEngine) saveJournal(syncFile bool, forceCompleted bool) {
	if e.stateFilePath == "" {
		return
	}
	e.journalMu.Lock()
	defer e.journalMu.Unlock()

	// CRITICAL DURABILITY ORDER (Codex P1-3):
	// 1) Freeze committed snapshot under e.mu first,
	// 2) Unlock e.mu and f.Sync() the payload file so every byte claimed in the snapshot is durable on disk,
	// 3) Atomically write & rename .hyper.json.tmp -> .hyper.json.
	e.mu.Lock()
	e.compactCompletedSegmentsLocked()
	f := e.file
	segs := make([]JournalSegment, 0, len(e.segments)+1)
	maxID := e.nextSegID
	var verifiedDl int64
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
		if s.id >= maxID {
			maxID = s.id + 1
		}
		verifiedDl += maxInt64(0, cur-s.start)
		segs = append(segs, JournalSegment{
			ID:        s.id,
			Start:     s.start,
			Current:   cur,
			Committed: cur,
			End:       endVal,
			Status:    st,
		})
	}
	// Always serialize any remaining unclaimed frontier [frontier .. totalBytes-1] as a contiguous pending suffix
	// so .hyper.json covers [0 .. totalBytes-1] with zero gaps and 100% Option 1 JS compatibility.
	if e.acceptRanges && e.totalBytes > 0 && e.frontier < e.totalBytes && !forceCompleted {
		segs = append(segs, JournalSegment{
			ID:        maxID,
			Start:     e.frontier,
			Current:   e.frontier,
			Committed: e.frontier,
			End:       e.totalBytes - 1,
			Status:    "pending",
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
		DownloadedBytes: verifiedDl,
		AcceptRanges:    e.acceptRanges,
		ETag:            e.etag,
		LastModified:    e.lastModified,
		MaxConnections:  e.cfg.MaxConnections,
		ElapsedMs:       elapsed,
		Segments:        segs,
	}
	e.mu.Unlock()

	if syncFile && f != nil {
		if err := f.Sync(); err != nil {
			// Never advertise unsynced bytes in .hyper.json if payload sync failed.
			return
		}
	}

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

func (e *TurboEngine) initFreshSegments(initEnd int64) {
	e.segments = nil
	e.downloadedBytes.Store(0)

	if !e.acceptRanges || e.totalBytes <= 0 {
		e.effectiveConns = 1
		e.admittedConns = 1
		e.targetConns = 1
		e.frontier = e.totalBytes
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

	// Smart concurrency scaling — parity-locked with engine.js / Android.
	// Soft-cap: <256KB→1 | <2MB→≤16 | <16MB→≤32 | ≥16MB→full maxConnections (128 Extreme).
	smartCap := e.cfg.MaxConnections
	extreme := e.cfg.MaxConnections >= 128
	if e.totalBytes < 256*1024 {
		smartCap = 1
	} else if e.totalBytes < 2*1024*1024 {
		smartCap = minInt(smartCap, 16)
	} else if e.totalBytes < 16*1024*1024 {
		smartCap = minInt(smartCap, 32)
	}
	if smartCap < 1 {
		smartCap = 1
	}
	e.targetConns = smartCap
	e.effectiveConns = smartCap
	// Extreme (or small caps): admit every allowed slot immediately (peak == smartCap).
	if extreme || smartCap <= 16 {
		e.admittedConns = smartCap
	} else {
		e.admittedConns = minInt(16, smartCap)
	}
	e.chunkSize = computeChunkSize(e.totalBytes, smartCap, e.finalURL)

	// Chunk #0 belongs to ALREADY-OPEN Conn #1 ([0 .. initSegEnd]), finishing cleanly to io.EOF for 100% HTTP/1.1 reuse!
	// All remaining bytes [initSegEnd+1 .. totalBytes-1] live in the Bounded Keep-Alive Frontier Work-Queue!
	initSegEnd := e.totalBytes - 1
	if initEnd >= 0 && initEnd < initSegEnd {
		initSegEnd = initEnd
	}
	seg0 := &Segment{id: 0, start: 0, status: "pending"}
	seg0.current.Store(0)
	seg0.committed.Store(0)
	seg0.end.Store(initSegEnd)
	e.segments = []*Segment{seg0}
	e.frontier = initSegEnd + 1
	e.nextSegID = 1
}

// summarizeSegments maps live segment coverage spatially across uniform byte buckets for crisp UI display.
func (e *TurboEngine) summarizeSegments(maxBuckets int) ([]SegmentSummary, bool) {
	type segSnap struct {
		start  int64
		cur    int64
		end    int64
		status string
		spd    int64
	}
	e.mu.Lock()
	snaps := make([]segSnap, 0, len(e.segments)+1)
	for _, s := range e.segments {
		snaps = append(snaps, segSnap{
			start:  s.start,
			cur:    s.current.Load(),
			end:    s.end.Load(),
			status: s.status,
			spd:    s.speedBps.Load(),
		})
	}
	frontier := e.frontier
	total := e.totalBytes
	targetConns := e.targetConns
	e.mu.Unlock()

	if len(snaps) == 0 && (total <= 0 || frontier >= total) {
		return []SegmentSummary{}, false
	}
	if total <= 0 {
		s := snaps[0]
		return []SegmentSummary{{
			ID:       0,
			Start:    s.start,
			Current:  s.cur,
			End:      s.end,
			Status:   s.status,
			SpeedBps: s.spd,
			Progress: 0,
		}}, false
	}
	if frontier < total {
		snaps = append(snaps, segSnap{
			start:  frontier,
			cur:    frontier,
			end:    total - 1,
			status: "pending",
		})
	}

	buckets := maxInt(1, minInt(maxBuckets, maxInt(targetConns, len(snaps))))
	if total < int64(buckets)*64*1024 {
		buckets = maxInt(1, int(total/(64*1024)))
	}
	if buckets > maxBuckets {
		buckets = maxBuckets
	}
	chunkLen := (total + int64(buckets) - 1) / int64(buckets)
	out := make([]SegmentSummary, 0, buckets)
	for b := 0; b < buckets; b++ {
		bStart := int64(b) * chunkLen
		if bStart >= total {
			break
		}
		bEnd := minInt64(total-1, bStart+chunkLen-1)
		bTotal := bEnd - bStart + 1
		var bDone, bSpd int64
		anyDl := false
		for _, s := range snaps {
			if s.end < bStart || s.start > bEnd {
				continue
			}
			ovStart := maxInt64(bStart, s.start)
			ovEnd := minInt64(bEnd, s.end)
			if ovEnd < ovStart {
				continue
			}
			if s.status == "completed" {
				bDone += (ovEnd - ovStart + 1)
			} else if s.cur > ovStart {
				bDone += minInt64(ovEnd+1, s.cur) - ovStart
			}
			if s.status == "downloading" || s.status == "completing" {
				anyDl = true
				bSpd += s.spd
			}
		}
		if bDone > bTotal {
			bDone = bTotal
		}
		st := "pending"
		if bDone >= bTotal {
			st = "completed"
		} else if anyDl {
			st = "downloading"
		}
		prog := int(minInt64(100, (bDone*100)/maxInt64(1, bTotal)))
		out = append(out, SegmentSummary{
			ID:       b,
			Start:    bStart,
			Current:  bStart + bDone,
			End:      bEnd,
			Status:   st,
			SpeedBps: bSpd,
			Progress: prog,
		})
	}
	return out, len(snaps) > maxBuckets || frontier < total
}

// startInitialRequest opens Connection #1 with bounded `Range: bytes=0-1048575` (Zero-Startup-Tax + 100% HTTP/1.1 Keep-Alive Reuse!).
// Small files (<=1MB) finish completely in 1 RTT; larger files hand Chunk #0 cleanly to Worker #0 which finishes to exact io.EOF and recycles its warm socket.
func (e *TurboEngine) startInitialRequest() (*http.Response, int64, context.CancelFunc, bool, error) {
	target := e.finalURL
	useRange := true
	initEnd := int64(1024*1024 - 1)
	if e.cfg.MaxBytesLimit > 0 && e.cfg.MaxBytesLimit < 1024*1024 {
		initEnd = e.cfg.MaxBytesLimit - 1
	}
	for attempt := 0; attempt <= 3; attempt++ {
		if err := e.waitForOrigin(); err != nil {
			return nil, 0, nil, false, err
		}
		if e.ctx.Err() != nil {
			return nil, 0, nil, false, e.ctx.Err()
		}
		reqCtx, reqCancel := context.WithCancel(e.ctx)
		var req *http.Request
		var err error
		if useRange {
			req, err = e.buildRequest(reqCtx, target, 0, initEnd, false, false)
		} else {
			req, err = e.buildRequest(reqCtx, target, 0, -1, false, false)
		}
		if err != nil {
			reqCancel()
			return nil, 0, nil, false, err
		}
		resp, err := e.clients[0].Do(req)
		if err != nil {
			reqCancel()
			if attempt < 2 && e.ctx.Err() == nil {
				e.retryEvents.Add(1)
				time.Sleep(time.Duration(200*(attempt+1)) * time.Millisecond)
				continue
			}
			return nil, 0, nil, false, err
		}

		if (resp.StatusCode == 429 || resp.StatusCode == 503) && attempt < 3 {
			wait := parseRetryAfter(resp.Header.Get("Retry-After"), attempt)
			e.retryEvents.Add(1)
			e.emitter.EmitProgress(OutEvent{Type: "origin-cooldown", FinalURL: resp.Request.URL.String(), CooldownUntil: time.Now().Add(wait).UnixMilli()})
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

		if fn := parseContentDispositionFilename(resp.Header.Get("Content-Disposition")); fn != "" && !isGenericName(fn) {
			if e.fileName == "" || isGenericName(e.fileName) || (!hasRealFileExt(e.fileName) && hasRealFileExt(fn)) {
				e.fileName = fn
			}
		}

		var wireEnd int64 = -1
		if resp.StatusCode == 206 {
			_, endPos, total, ok := e.validate206(resp.Header.Get("Content-Range"), 0, -1, true)
			if ok && total > 0 {
				e.acceptRanges = true
				e.probeTotalBytes = total
				e.totalBytes = total
				wireEnd = endPos
			} else if useRange {
				// Bounded 206 with unknown total (e.g. `Content-Range: bytes 0-1048575/*`) cannot safely truncate at 1 MiB;
				// retry once as an unbounded GET so the entire file streams cleanly!
				_ = resp.Body.Close()
				reqCancel()
				useRange = false
				continue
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
		seg.writeMu.Lock()
		defer seg.writeMu.Unlock()
		// If a hedged tail racer already durably committed the entire segment, drop redundant primary flush cleanly.
		segEnd := seg.end.Load()
		if segEnd >= 0 && seg.committed.Load() > segEnd {
			coalesce = coalesce[:0]
			return nil
		}
		e.mu.Lock()
		f := e.file
		e.mu.Unlock()
		if f == nil {
			return errors.New("file handle closed")
		}
		written := 0
		writeStarted := time.Now()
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
		writeTime := time.Since(writeStarted)
		e.lastWriteMicros.Store(maxInt64(1, writeTime.Microseconds()))
		if e.cfg.AutoMax && writeTime > 75*time.Millisecond {
			e.slowWrites.Add(1)
		}
		newCommitted := coalesceOff + int64(len(coalesce))
		if newCommitted > seg.committed.Load() {
			seg.committed.Store(newCommitted)
		}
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

		// Rate-limit BEFORE reading so no stolen boundary can ever race while blocked in limiter.Wait().
		if e.limiter.IsLimited() {
			if lerr := e.limiter.Wait(e.ctx, maxRead); lerr != nil {
				_ = flushCoalesce()
				return lerr
			}
		}

		n, rerr := resp.Body.Read(readBuf[:maxRead])
		if n > 0 {
			// Hold per-segment boundMu ONLY across pure RAM boundary check + current advance so tail-split can NEVER overlap!
			seg.boundMu.Lock()
			curEnd = seg.end.Load()
			curPos = seg.current.Load()
			usable := n
			overEnd := false
			if curEnd >= 0 {
				allowed := curEnd - curPos + 1
				if allowed <= 0 {
					overEnd = true
					usable = 0
				} else if int64(usable) > allowed {
					usable = int(allowed)
				}
			}
			if usable > 0 {
				seg.current.Add(int64(usable))
				seg.bytesWin.Add(int64(usable))
				seg.lastDataMs.Store(time.Now().UnixMilli())
				e.downloadedBytes.Add(int64(usable))
			}
			reachedEnd := curEnd >= 0 && seg.current.Load() > curEnd
			seg.boundMu.Unlock()

			if overEnd {
				if err := flushCoalesce(); err != nil {
					return err
				}
				return nil
			}
			if usable > 0 {
				coalesce = append(coalesce, readBuf[:usable]...)
			}

			if len(coalesce) >= writeCoalesceSize {
				if err := flushCoalesce(); err != nil {
					return err
				}
			}

			if reachedEnd {
				if err := flushCoalesce(); err != nil {
					return err
				}
				// CRITICAL FOR 100% HTTP/1.1 KEEP-ALIVE REUSE (only on exact Content-Length responses where EOF is non-blocking):
				// Read the trailing io.EOF so Go net/http returns the warm TCP+TLS socket to idleConn without stalling chunked/H2 streams!
				if wireEnd >= 0 && curEnd == wireEnd && resp.ContentLength >= 0 && !errors.Is(rerr, io.EOF) {
					var eofProbe [1]byte
					_, _ = resp.Body.Read(eofProbe[:])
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

func (e *TurboEngine) hasUnfinishedWorkLocked() bool {
	if e.acceptRanges && e.totalBytes > 0 && e.frontier < e.totalBytes {
		return true
	}
	for _, s := range e.segments {
		if s.status == "pending" || s.status == "downloading" || s.status == "completing" {
			return true
		}
	}
	return false
}

func (e *TurboEngine) runWorkerLoop(slot int, preOpenedSeg *Segment, preOpenedResp *http.Response, preWireEnd int64, preCancel context.CancelFunc) {
	defer e.wg.Done()
	client := e.clientForSlot(slot)

	if preOpenedSeg != nil && preOpenedResp != nil {
		e.executeAssignedSegment(slot, client, preOpenedSeg, preOpenedResp, preWireEnd, preCancel)
	}

	for {
		e.mu.Lock()
		var seg *Segment
		var isHedge bool
		for {
			if e.aborted || e.ctx.Err() != nil || e.fatalErr != nil {
				e.mu.Unlock()
				return
			}
			seg, isHedge = e.claimNextWorkLocked()
			if seg != nil {
				break
			}
			if !e.hasUnfinishedWorkLocked() {
				e.mu.Unlock()
				return
			}
			e.cond.Wait()
		}
		e.mu.Unlock()

		if isHedge {
			e.executeHedgedTailRace(slot, seg)
		} else {
			e.executeAssignedSegment(slot, client, seg, nil, -1, nil)
		}
	}
}

func (e *TurboEngine) attachReuseTrace(ctx context.Context) context.Context {
	return httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
		GotConn: func(info httptrace.GotConnInfo) {
			if info.Reused {
				e.reusedConns.Add(1)
			}
		},
	})
}

// executeHedgedTailRace implements Google "The Tail at Scale" Buffer-Then-CAS speculative racing for final <=256KB stragglers.
// Reads the entire small tail range into memory on an alternate transport/CDN edge IP; only the atomic winner writes to disk.
func (e *TurboEngine) executeHedgedTailRace(slot int, seg *Segment) {
	defer func() {
		e.mu.Lock()
		seg.hedged = false
		if e.activeHedges > 0 {
			e.activeHedges--
		}
		e.cond.Broadcast()
		e.mu.Unlock()
	}()

	curStart := seg.committed.Load()
	if curStart < seg.start {
		curStart = seg.start
	}
	curEnd := seg.end.Load()
	if curEnd < curStart {
		return
	}
	expectedLen := curEnd - curStart + 1
	if expectedLen <= 0 || expectedLen > 256*1024 {
		return
	}

	hCtx, hCancel := context.WithTimeout(e.ctx, 4*time.Second)
	defer hCancel()
	req, err := e.buildRequest(e.attachReuseTrace(hCtx), e.finalURL, curStart, curEnd, false, true)
	if err != nil {
		return
	}
	altClient := e.alternateClientForSlot(slot)
	resp, err := altClient.Do(req)
	if err != nil {
		return
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != 206 {
		return
	}
	if _, _, _, ok := e.validate206(resp.Header.Get("Content-Range"), curStart, curEnd, false); !ok {
		return
	}
	buf := make([]byte, expectedLen)
	n, err := io.ReadFull(resp.Body, buf)
	e.hedgeBytes.Add(int64(n))
	if err != nil {
		return
	}
	var eofProbe [1]byte
	_, _ = resp.Body.Read(eofProbe[:])

	// Atomically claim write completion ownership ONLY if primary has not already completed or mutated boundaries.
	e.mu.Lock()
	if e.aborted || e.ctx.Err() != nil || seg.status != "downloading" || seg.end.Load() != curEnd {
		e.mu.Unlock()
		return
	}
	seg.status = "completing"
	primaryCancel := seg.cancelFn
	f := e.file
	e.mu.Unlock()

	if primaryCancel != nil {
		primaryCancel()
	}
	if f == nil {
		e.mu.Lock()
		if seg.status == "completing" {
			seg.status = "pending"
		}
		e.cond.Broadcast()
		e.mu.Unlock()
		return
	}

	seg.writeMu.Lock()
	written := 0
	for written < len(buf) {
		n, werr := f.WriteAt(buf[written:], curStart+int64(written))
		if werr != nil || n <= 0 {
			seg.writeMu.Unlock()
			e.mu.Lock()
			if seg.status == "completing" {
				seg.status = "pending"
			}
			e.cond.Broadcast()
			e.mu.Unlock()
			return
		}
		written += n
	}
	targetPos := curEnd + 1
	if targetPos > seg.committed.Load() {
		seg.committed.Store(targetPos)
	}
	seg.writeMu.Unlock()

	e.mu.Lock()
	prevCur := seg.current.Swap(targetPos)
	if targetPos > prevCur {
		e.downloadedBytes.Add(targetPos - prevCur)
	}
	seg.status = "completed"
	seg.speedBps.Store(0)
	seg.retries = 0
	seg.slowTicks = 0
	e.hedgeWins.Add(1)
	if len(e.segments) > 64 {
		e.compactCompletedSegmentsLocked()
	}
	e.cond.Broadcast()
	e.mu.Unlock()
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
	seg.attemptGen++
	myGen := seg.attemptGen
	seg.cancelFn = cancelAll
	seg.lastDataMs.Store(time.Now().UnixMilli())
	e.mu.Unlock()
	defer func() {
		cancelAll()
		e.mu.Lock()
		// Generation fence: never let a stale attempt clear a newer retry's cancelFn!
		if seg.attemptGen == myGen {
			seg.cancelFn = nil
		}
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
		req, err = e.buildRequest(e.attachReuseTrace(wCtx), e.finalURL, reqStart, reqEnd, false, e.acceptRanges)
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

func (e *TurboEngine) noteActiveWorkersLocked() {
	active := int64(e.activeWorkers + e.activeHedges)
	if active > e.peakActiveWorkers.Load() {
		e.peakActiveWorkers.Store(active)
	}
}

// claimNextWorkLocked assigns work in strict 4-phase HyperSaturation priority (caller MUST hold e.mu):
//   Phase 1: Ready pending segment (retry/resumed) whose backoff has elapsed.
//   Phase 2: Bounded Keep-Alive Frontier Work-Queue (immutable chunks -> 100% HTTP/1.1 Keep-Alive reuse, ZERO socket teardown!).
//   Phase 3: Tail-Sprint IDM In-Half Dynamic Splitting (when frontier == totalBytes, down to 64KB chunks).
//   Phase 4: Google "The Tail at Scale" Buffer-Then-CAS Hedged Tail Race (for final <=256KB stragglers).
func (e *TurboEngine) claimNextWorkLocked() (*Segment, bool) {
	if e.aborted || e.ctx.Err() != nil || e.fatalErr != nil {
		return nil, false
	}
	nowMs := time.Now().UnixMilli()
	if nowMs < maxInt64(e.rateLimitUntilMs, e.originCooldownUntil) {
		return nil, false
	}
	connBudget := minInt(e.connectionBudget, minInt(e.effectiveConns, e.admittedConns))
	connBudget -= e.activeHedges
	if connBudget < 1 {
		return nil, false
	}

	// Phase 1: Ready pending segment (e.g., resumed segment or retry whose backoff expired).
	if e.activeWorkers < connBudget {
		for _, s := range e.segments {
			if s.status == "pending" && nowMs >= s.retryAfterMs {
				s.status = "downloading"
				s.lastDataMs.Store(nowMs)
				e.activeWorkers++
				e.noteActiveWorkersLocked()
				return s, false
			}
		}
	}

	// Phase 2: Dispense next immutable bounded Keep-Alive chunk from virgin frontier [frontier .. totalBytes-1].
	if e.acceptRanges && e.totalBytes > 0 && e.frontier < e.totalBytes && e.activeWorkers < connBudget {
		sz := e.chunkSize
		if sz < 64*1024 {
			sz = 256 * 1024
		}
		st := e.frontier
		en := minInt64(e.totalBytes-1, st+sz-1)
		// Avoid leaving a tiny <64KB sliver at the very end of the file; absorb it cleanly into the last chunk.
		if e.totalBytes-1-en > 0 && e.totalBytes-1-en < 64*1024 {
			en = e.totalBytes - 1
		}
		e.frontier = en + 1
		seg := &Segment{
			id:     e.nextSegID,
			start:  st,
			status: "downloading",
		}
		e.nextSegID++
		seg.current.Store(st)
		seg.committed.Store(st)
		seg.end.Store(en)
		seg.lastDataMs.Store(nowMs)
		e.segments = append(e.segments, seg)
		e.activeWorkers++
		e.noteActiveWorkersLocked()
		return seg, false
	}

	// Phase 3 & 4 ONLY engage once the virgin frontier is 100% dispatched (Tail Sprint) and not rate-limited.
	if !e.acceptRanges || e.totalBytes <= 0 || e.frontier < e.totalBytes || e.limiter.IsLimited() {
		return nil, false
	}

	// Phase 3: Tail-Sprint IDM Dynamic In-Half Splitting (two-tier minSplit: 256KB >16MB left, 64KB in final 16MB sprint)
	// Keeps ALL threads saturated right up to 100% without tearing down fast sockets that are <350ms from clean EOF!
	if e.activeWorkers < connBudget && len(e.segments) < 1024 {
		remTotal := maxInt64(0, e.totalBytes-e.downloadedBytes.Load())
		minSplit := int64(64 * 1024)
		minEta := 0.15
		if remTotal > 16*1024*1024 {
			minSplit = 256 * 1024
			minEta = 0.35
		}
		var donor *Segment
		var bestScore float64 = -1
		var donorRem int64
		for _, s := range e.segments {
			if s.status != "downloading" || s.hedged {
				continue
			}
			cur := s.current.Load()
			en := s.end.Load()
			rem := en - cur + 1
			if rem < minSplit*2 {
				continue
			}
			spd := s.speedBps.Load()
			if spd > 0 {
				etaSec := float64(rem) / float64(spd)
				if etaSec < minEta {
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
		if donor != nil && donorRem >= minSplit*2 {
			// Serialize against donor's consumeStream current advance via donor.boundMu so stolen boundary NEVER overlaps!
			donor.boundMu.Lock()
			cur := donor.current.Load()
			oldEnd := donor.end.Load()
			rem := oldEnd - cur + 1
			var newStart int64
			splitOk := false
			if rem >= minSplit*2 {
				newStart = cur + rem/2
				donor.end.Store(newStart - 1)
				splitOk = true
			}
			donor.boundMu.Unlock()
			if splitOk {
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
				e.noteActiveWorkersLocked()
				e.stealCount.Add(1)
				return newSeg, false
			}
		}
	}

	// Phase 4: Buffer-Then-CAS Hedged Tail Race for final sub-256KB stragglers (eliminates [57..1] tail drag!).
	canHedge := e.activeHedges < 8
	if e.cfg.AutoMax {
		remaining := e.totalBytes - e.downloadedBytes.Load()
		canHedge = e.activeHedges == 0 && remaining > 0 && remaining <= minInt64(16*1024*1024, e.totalBytes/10) && !e.limiter.IsLimited()
	}
	if canHedge && e.activeWorkers < connBudget {
		var victim *Segment
		var worstScore float64 = -1
		for _, s := range e.segments {
			if s.status != "downloading" || s.hedged {
				continue
			}
			cur := s.committed.Load()
			if cur < s.start {
				cur = s.start
			}
			en := s.end.Load()
			rem := en - cur + 1
			if rem <= 0 || rem > 256*1024 {
				continue
			}
			idleMs := nowMs - s.lastDataMs.Load()
			spd := s.speedBps.Load()
			etaSec := float64(rem) / float64(maxInt64(32*1024, spd))
			if idleMs >= 450 || etaSec >= 0.18 {
				score := etaSec + float64(idleMs)/1000.0
				if score > worstScore {
					worstScore = score
					victim = s
				}
			}
		}
		if victim != nil {
			victim.hedged = true
			e.activeHedges++
			e.noteActiveWorkersLocked()
			return victim, true
		}
	}

	return nil, false
}

func (e *TurboEngine) finishSegment(seg *Segment, err error, statusCode int, retryAfter time.Duration) {
	e.mu.Lock()
	if e.activeWorkers > 0 {
		e.activeWorkers--
	}
	// If a hedged racer already completed this segment cleanly, do NOT overwrite its completed status!
	if seg.status == "completed" || seg.status == "completing" {
		seg.speedBps.Store(0)
		e.cond.Broadcast()
		e.mu.Unlock()
		return
	}
	if e.aborted || e.ctx.Err() != nil {
		if seg.status == "downloading" {
			seg.status = "pending"
		}
		seg.speedBps.Store(0)
		e.cond.Broadcast()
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
		if len(e.segments) > 64 {
			e.compactCompletedSegmentsLocked()
		}
		e.cond.Broadcast()
		e.mu.Unlock()
		return
	}
	if err == nil {
		err = errors.New("segment ended with uncommitted bytes")
	}

	// Failure path: track retries, set non-blocking per-segment retryAfterMs so workers stay busy on other chunks!
	seg.speedBps.Store(0)
	seg.retries++
	e.retryEvents.Add(1)
	nowMs := time.Now().UnixMilli()
	isRateLimit := statusCode == 429 || statusCode == 503
	if isRateLimit {
		e.lastCongestionMs = nowMs
		floor := minInt(8, e.targetConns)
		if e.cfg.AutoMax {
			floor = 1
			e.connectionReason = "server-cooldown"
		}
		if floor < 1 {
			floor = 1
		}
		e.effectiveConns = maxInt(floor, e.effectiveConns/2)
		if retryAfter <= 0 {
			retryAfter = time.Second
		}
		until := nowMs + retryAfter.Milliseconds()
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
		e.aborted = true
		e.cond.Broadcast()
		e.mu.Unlock()
		e.cancelCtx()
		return
	}

	backoff := retryAfter
	if backoff <= 0 {
		backoff = time.Duration(minInt(2000, 150*seg.retries)) * time.Millisecond
	}
	seg.retryAfterMs = nowMs + backoff.Milliseconds()
	seg.status = "pending"
	e.cond.Broadcast()
	e.mu.Unlock()

	// Schedule exact wake-up when retry cooldown expires so sleeping workers wake immediately.
	e.scheduleWakeAfter(backoff + 5*time.Millisecond)
}

type autoMaxSample struct {
	at, bytes, hold int64
	baseline        float64
	previous        int
}

// tuneAutoMaxLocked admits more workers only while useful throughput improves.
func (e *TurboEngine) tuneAutoMaxLocked(sample *autoMaxSample, now, bytes int64, limited bool) {
	if now < maxInt64(e.rateLimitUntilMs, e.originCooldownUntil) {
		*sample = autoMaxSample{}
		return
	}
	cap := minInt(e.targetConns, e.connectionBudget)
	if limited || !e.acceptRanges || cap < 2 || e.totalBytes-bytes < 2*1024*1024 {
		return
	}
	if sample.at == 0 {
		sample.at, sample.bytes = now, bytes
		return
	}
	if now-sample.at < 500 {
		return
	}
	rate := float64(bytes-sample.bytes) * 1000 / float64(now-sample.at)
	sample.at, sample.bytes = now, bytes
	if e.slowWrites.Swap(0) > 0 {
		e.effectiveConns = maxInt(1, minInt(cap, e.effectiveConns)*3/4)
		e.connectionReason = "disk-backpressure"
		sample.baseline, sample.hold = 0, now+3000
		return
	}
	if rate <= 0 || now < sample.hold {
		return
	}
	if sample.baseline > 0 && rate <= sample.baseline*1.08 {
		e.effectiveConns = minInt(cap, sample.previous)
		e.connectionReason = "throughput-plateau"
		sample.baseline, sample.hold = 0, now+12000
		return
	}
	count := minInt(cap, e.effectiveConns)
	if sample.baseline > 0 && e.activeWorkers >= count && cap == e.targetConns {
		e.autoVerifiedConnections = count
	}
	if count >= cap {
		sample.baseline = 0
		e.connectionReason = "connection-cap"
		if cap < e.targetConns {
			e.connectionReason = "shared-budget"
		}
		return
	}
	strongScaling := sample.baseline > 0 && rate >= sample.baseline*1.5 && count <= 32 && e.activeWorkers >= count
	sample.baseline, sample.previous = rate, count
	next := count + (count+1)/2
	if count < 32 {
		next = count * 2
	}
	e.effectiveConns = minInt(cap, next)
	e.connectionReason = "measuring"
	if strongScaling {
		e.effectiveConns = minInt(cap, count*3)
		e.connectionReason = "parallel-scaling"
	}
}

func (e *TurboEngine) startTelemetryAndWatchdog() func() {
	stopCh := make(chan struct{})
	checkpointCh := make(chan struct{}, 1)
	var cpWg sync.WaitGroup
	cpWg.Add(1)
	go func() {
		defer cpWg.Done()
		for range checkpointCh {
			if e.ctx.Err() != nil {
				return
			}
			e.saveJournal(true, false)
		}
	}()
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
		var autoSample autoMaxSample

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
						// Faster recovery in final tail sprint (<= 16MB left and >= 90% done): recycle silent straggler after 2.2s,
						// while keeping calm 6.0s Wi-Fi-safe tolerance during main body transfer.
						inFinalTail := e.totalBytes > 0 && (float64(curBytes)/float64(e.totalBytes) >= 0.90) && ((e.totalBytes - curBytes) <= 16*1024*1024)
						stallThresholdMs := int64(6000)
						if inFinalTail {
							stallThresholdMs = 2200
						}
						if idleMs > stallThresholdMs && s.cancelFn != nil {
							s.lastDataMs.Store(nowMs)
							e.recycleCount.Add(1)
							s.cancelFn()
						}
					} else {
						s.speedBps.Store(0)
						s.bytesWin.Store(0)
					}
				}
				// AIMD recovery (+2 connections every 5s of clean streaming) & wake idle tail racers.
				if e.cfg.AutoMax {
					e.tuneAutoMaxLocked(&autoSample, nowMs, curBytes, isLimited)
				} else if e.effectiveConns < e.targetConns && nowMs >= e.rateLimitUntilMs {
					if nowMs-e.lastCongestionMs >= 5000 && nowMs-e.lastAimdStepMs >= 5000 {
						e.lastAimdStepMs = nowMs
						e.effectiveConns = minInt(e.targetConns, e.effectiveConns+2)
					}
				}
				activeNow := e.activeWorkers + e.activeHedges
				effective := minInt(e.connectionBudget, minInt(e.effectiveConns, e.admittedConns))
				reason := e.connectionReason
				congested := e.lastCongestionMs > 0
				cooldown := e.rateLimitUntilMs
				// Periodically wake cond so tail-hedge idleMs/ETA thresholds or AIMD increases trigger promptly.
				if e.activeWorkers < minInt(e.effectiveConns, e.admittedConns) && e.hasUnfinishedWorkLocked() {
					e.cond.Broadcast()
				}
				e.mu.Unlock()

				segs, summarized := e.summarizeSegments(64)
				elapsed := e.priorElapsedMs + time.Since(e.startTime).Milliseconds()
				e.emitter.EmitProgress(OutEvent{
					Type:                 "progress",
					DownloadedBytes:      curBytes,
					TotalBytes:           e.totalBytes,
					CurrentSpeedBps:      curSpd,
					PeakSpeedBps:         e.peakSpeedBps.Load(),
					EtaSeconds:           etaPtr,
					ElapsedMs:            elapsed,
					StealCount:           e.stealCount.Load(),
					RecycleCount:         e.recycleCount.Load(),
					ActiveWorkers:        activeNow,
					EffectiveConnections: effective,
					ConnectionReason:     reason,
					AutoCongested:        congested,
					CooldownUntil:        cooldown,
					RetryEvents:           e.retryEvents.Load(),
					LastWriteMs:           e.lastWriteMs(),
					PeakActiveWorkers:    int(e.peakActiveWorkers.Load()),
					ReusedConns:          e.reusedConns.Load(),
					HedgeWins:            e.hedgeWins.Load(),
					HedgeBytes:           e.hedgeBytes.Load(),
					CdnIPs:               e.dialer.getRecordedIPs(),
					Protocol:             e.protocol,
					Segments:             segs,
					SegmentsSummarized:   summarized,
				})

				// Trigger async non-blocking durable journal checkpoint every 4s (16 ticks) so f.Sync never stalls the watchdog.
				if tickCount%16 == 0 {
					select {
					case checkpointCh <- struct{}{}:
					default:
					}
				}

				lastTime = now
				lastBytes = curBytes
			}
		}
	}()
	return func() {
		close(stopCh)
		twg.Wait()
		close(checkpointCh)
		cpWg.Wait()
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

	explicitPath := e.filePath != ""
	if !explicitPath {
		e.fileName = sanitizeFileName(e.fileName)
		finalFn := extractURLFileName(e.finalURL)
		origFn := extractURLFileName(e.cfg.URL)
		if e.fileName == "" || isGenericName(e.fileName) {
			if finalFn != "" && !isGenericName(finalFn) {
				e.fileName = finalFn
			} else if origFn != "" && !isGenericName(origFn) {
				e.fileName = origFn
			} else if finalFn != "" {
				e.fileName = finalFn
			} else if e.fileName == "" && origFn != "" {
				e.fileName = origFn
			}
		} else if !hasRealFileExt(e.fileName) && finalFn != "" && !isGenericName(finalFn) && hasRealFileExt(finalFn) && strings.EqualFold(e.fileName, origFn) {
			// Caller forwarded the extensionless redirect slug from original URL while server redirected to a concrete filename (e.g. .../latest -> ...Setup.exe).
			e.fileName = finalFn
		}
		if e.fileName == "" {
			ext := mimeToExt(e.mimeType)
			if ext == "" {
				ext = ".bin"
			}
			e.fileName = fmt.Sprintf("download_%d%s", time.Now().UnixMilli(), ext)
		} else if !hasRealFileExt(e.fileName) {
			if ext := mimeToExt(e.mimeType); ext != "" {
				e.fileName = sanitizeFileName(e.fileName + ext)
			}
		}
	} else {
		e.fileName = sanitizeFileName(e.fileName)
		if e.fileName == "" {
			e.fileName = filepath.Base(e.filePath)
		}
	}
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
		// Check if already 100% completed on disk (including zero remaining virgin frontier)!
		allDone := len(e.segments) > 0 && (!e.acceptRanges || e.totalBytes <= 0 || e.frontier >= e.totalBytes)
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
		e.initFreshSegments(wireEnd0)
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

	if e.cfg.AutoMax {
		e.mu.Lock()
		e.admittedConns = e.targetConns
		start := 4
		e.connectionReason = "measuring"
		profileURL, profileErr := url.Parse(e.cfg.FinalURL)
		finalURL, finalErr := url.Parse(e.finalURL)
		if e.acceptRanges && e.totalBytes >= 16*1024*1024 && !e.limiter.IsLimited() &&
			profileErr == nil && finalErr == nil && profileURL.Scheme == finalURL.Scheme &&
			strings.EqualFold(profileURL.Host, finalURL.Host) && e.cfg.AutoStartConnections > 4 {
			start = minInt(32, e.cfg.AutoStartConnections)
			e.connectionReason = "known-origin"
		}
		e.effectiveConns = minInt(e.targetConns, start)
		if !e.acceptRanges {
			e.effectiveConns = 1
			e.connectionReason = "single-stream"
		}
		e.mu.Unlock()
	}
	stopTelemetry := e.startTelemetryAndWatchdog()

	// Paced Wave Admission: Hyper-Turbo ramps +16/50ms; Extreme Full-Max already admitted 100% above.
	waveStop := make(chan struct{})
	var waveWg sync.WaitGroup
	if e.acceptRanges && e.targetConns > e.admittedConns {
		waveWg.Add(1)
		go func() {
			defer waveWg.Done()
			ticker := time.NewTicker(50 * time.Millisecond)
			defer ticker.Stop()
			for {
				select {
				case <-waveStop:
					return
				case <-e.ctx.Done():
					return
				case <-ticker.C:
					e.mu.Lock()
					e.admittedConns = minInt(e.targetConns, e.admittedConns+16)
					done := e.admittedConns >= e.targetConns
					e.cond.Broadcast()
					e.mu.Unlock()
					if done {
						return
					}
				}
			}
		}()
	}

	// Launch Worker #0 with ALREADY-OPEN bounded Conn #1 (if fresh), and Workers #1..(N-1) ready on sync.Cond!
	numWorkers := e.targetConns
	if !e.acceptRanges {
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
		e.noteActiveWorkersLocked()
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
	close(waveStop)
	waveWg.Wait()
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

	// Verify full contiguous byte coverage across all segments and exhausted frontier!
	e.mu.Lock()
	e.compactCompletedSegmentsLocked()
	allCompleted := len(e.segments) > 0 && (!e.acceptRanges || e.totalBytes <= 0 || e.frontier >= e.totalBytes)
	var coveredCursor int64 = 0
	for _, s := range e.segments {
		if s.status != "completed" {
			allCompleted = false
			break
		}
		if e.totalBytes > 0 {
			if s.start != coveredCursor || s.committed.Load() <= s.end.Load() {
				allCompleted = false
				break
			}
			coveredCursor = s.end.Load() + 1
		}
	}
	if allCompleted && e.totalBytes > 0 && coveredCursor != e.totalBytes {
		allCompleted = false
	}
	e.mu.Unlock()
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
		ReusedConns:        e.reusedConns.Load(),
		HedgeWins:          e.hedgeWins.Load(),
		HedgeBytes:         e.hedgeBytes.Load(),
		ActiveWorkers:      int(e.peakActiveWorkers.Load()),
		PeakActiveWorkers:  int(e.peakActiveWorkers.Load()),
		CdnIPs:             e.dialer.getRecordedIPs(),
		Segments:           segs,
		SegmentsSummarized: summarized,

		AutoVerifiedConnections: e.autoVerifiedConnections,
		AutoCongested:           e.lastCongestionMs > 0,
		RetryEvents:             e.retryEvents.Load(),
		LastWriteMs:             e.lastWriteMs(),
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
					case "connections":
						if cmd.Bps >= 1 && cmd.Bps <= int64(eng.cfg.MaxConnections) {
							eng.mu.Lock()
							eng.connectionBudget = int(cmd.Bps)
							eng.cond.Broadcast()
							eng.mu.Unlock()
						}
					case "origin-cooldown":
						eng.mu.Lock()
						eng.originCooldownUntil = maxInt64(eng.originCooldownUntil, cmd.Bps)
						eng.mu.Unlock()
					case "pause":
						eng.mu.Lock()
						eng.pausedRequested = true
						eng.mu.Unlock()
						eng.signalAbort()
						return
					case "cancel":
						eng.mu.Lock()
						eng.canceledRequested = true
						eng.mu.Unlock()
						eng.signalAbort()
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
				eng.signalAbort()
				return
			}
		}
	}()

	exitCode := eng.Run()
	emitter.Close()
	os.Exit(exitCode)
}

// [/VERIFIED-GOLDEN]
