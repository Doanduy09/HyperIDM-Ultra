// [VERIFIED-GOLDEN: part1-native-turbo-tests | 2026-12-06 | DO NOT MODIFY UNLESS TARGETED]
package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func makePayload(size int, seed byte) []byte {
	b := make([]byte, size)
	for i := range b {
		b[i] = byte((i*31 + int(seed)) & 0xff)
	}
	return b
}

func sha256Hex(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

func TestSSRFIPClassification(t *testing.T) {
	blocked := []string{
		"127.0.0.1", "10.0.0.1", "172.16.0.1", "192.168.1.1", "169.254.169.254",
		"100.64.0.1", "0.0.0.0", "::1", "fc00::1", "fe80::1",
		"::ffff:127.0.0.1", "::ffff:10.1.2.3", "64:ff9b::127.0.0.1", "64:ff9b::169.254.169.254",
	}
	for _, s := range blocked {
		if !isDisallowedIP(net.ParseIP(s)) {
			t.Fatalf("expected IP %s to be blocked by SSRF filter", s)
		}
	}
	allowed := []string{"1.1.1.1", "8.8.8.8", "17.253.61.142", "2606:4700:7::da"}
	for _, s := range allowed {
		if isDisallowedIP(net.ParseIP(s)) {
			t.Fatalf("expected public IP %s to be allowed", s)
		}
	}
}

func TestContentDispositionUTF8Recovery(t *testing.T) {
	// Raw UTF-8 bytes interpreted as Latin-1 runes
	utf8Raw := []byte("Google_AI_Ultra_三步法.zip")
	latinRunes := make([]rune, len(utf8Raw))
	for i, b := range utf8Raw {
		latinRunes[i] = rune(b)
	}
	cd := `attachment; filename="` + string(latinRunes) + `"`
	if got := parseContentDispositionFilename(cd); got != "Google_AI_Ultra_三步法.zip" {
		t.Fatalf("UTF-8 recovery failed: got %q", got)
	}
	// Pure ISO-8859-1 must remain intact
	if got := parseContentDispositionFilename("attachment; filename=\"caf\u00e9.pdf\""); got != "café.pdf" {
		t.Fatalf("Latin-1 preservation failed: got %q", got)
	}
	// RFC 5987 filename*= takes precedence
	if got := parseContentDispositionFilename(`attachment; filename="fallback.zip"; filename*=UTF-8''hello%20world.zip`); got != "hello world.zip" {
		t.Fatalf("RFC5987 failed: got %q", got)
	}
}

func TestTurboMultiSegment429AndExactSHA256(t *testing.T) {
	payload := makePayload(2*1024*1024, 7)
	var hits429 atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if hits429.Add(1) <= 2 {
			w.Header().Set("Retry-After", "1")
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = w.Write([]byte("rate limited"))
			return
		}
		rng := r.Header.Get("Range")
		if strings.HasPrefix(rng, "bytes=") {
			parts := strings.Split(strings.TrimPrefix(rng, "bytes="), "-")
			st, _ := strconv.ParseInt(parts[0], 10, 64)
			en := int64(len(payload) - 1)
			if len(parts) > 1 && parts[1] != "" {
				if parsed, err := strconv.ParseInt(parts[1], 10, 64); err == nil && parsed < en {
					en = parsed
				}
			}
			w.Header().Set("ETag", `"turbo-v1"`)
			w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", st, en, len(payload)))
			w.Header().Set("Content-Length", strconv.FormatInt(en-st+1, 10))
			w.WriteHeader(http.StatusPartialContent)
			_, _ = w.Write(payload[st : en+1])
			return
		}
		w.Header().Set("Content-Length", strconv.Itoa(len(payload)))
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(payload)
	}))
	defer srv.Close()

	dir := t.TempDir()
	outPath := filepath.Join(dir, "test2mb.bin")
	emitter := newEmitter()
	eng := newTurboEngine(StartConfig{
		ID:             "t-429",
		URL:            srv.URL + "/test2mb.bin",
		FilePath:       outPath,
		SaveDir:        dir,
		FileName:       "test2mb.bin",
		StateFilePath:  outPath + ".hyper.json",
		MaxConnections: 8,
		EnforceSafeURL: false,
	}, emitter)

	code := eng.Run()
	emitter.Close()
	if code != 0 {
		t.Fatalf("expected exit code 0, got %d (err=%v)", code, eng.fatalErr)
	}
	got, err := os.ReadFile(outPath)
	if err != nil {
		t.Fatalf("read output: %v", err)
	}
	if sha256Hex(got) != sha256Hex(payload) {
		t.Fatalf("SHA-256 mismatch: got %s want %s", sha256Hex(got), sha256Hex(payload))
	}
	if eng.peakSpeedBps.Load() <= 0 {
		t.Fatalf("expected positive peakSpeedBps on fast completion")
	}
	if _, err := os.Stat(outPath + ".hyper.json"); !os.IsNotExist(err) {
		t.Fatalf("expected journal to be deleted on completion")
	}
}

func TestTurboResumeFromJSJournalAndCrossOriginCookieStrip(t *testing.T) {
	payload := makePayload(1024*1024, 19)
	half := int64(512 * 1024)
	var leakedCookie atomic.Bool

	targetSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Cookie") != "" || r.Header.Get("Authorization") != "" {
			leakedCookie.Store(true)
		}
		rng := r.Header.Get("Range")
		parts := strings.Split(strings.TrimPrefix(rng, "bytes="), "-")
		st, _ := strconv.ParseInt(parts[0], 10, 64)
		en := int64(len(payload) - 1)
		if len(parts) > 1 && parts[1] != "" {
			if p, err := strconv.ParseInt(parts[1], 10, 64); err == nil && p < en {
				en = p
			}
		}
		w.Header().Set("ETag", `"etag-resume"`)
		w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", st, en, len(payload)))
		w.Header().Set("Content-Length", strconv.FormatInt(en-st+1, 10))
		w.WriteHeader(http.StatusPartialContent)
		_, _ = w.Write(payload[st : en+1])
	}))
	defer targetSrv.Close()

	// Different port -> different origin! Must strip Cookie & Authorization on redirect.
	redirSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, targetSrv.URL+"/resumed.bin", http.StatusFound)
	}))
	defer redirSrv.Close()

	dir := t.TempDir()
	outPath := filepath.Join(dir, "resumed.bin")
	partial := make([]byte, len(payload))
	copy(partial[:half], payload[:half])
	if err := os.WriteFile(outPath, partial, 0o644); err != nil {
		t.Fatal(err)
	}
	jf := JournalFile{
		ID:           "res-1",
		URL:          redirSrv.URL + "/resumed.bin",
		FinalURL:     targetSrv.URL + "/resumed.bin",
		FileName:     "resumed.bin",
		FilePath:     outPath,
		TotalBytes:   int64(len(payload)),
		AcceptRanges: true,
		ETag:         `"etag-resume"`,
		Segments: []JournalSegment{
			{ID: 0, Start: 0, Current: half, Committed: half, End: half - 1, Status: "completed"},
			{ID: 1, Start: half, Current: half, Committed: half, End: int64(len(payload) - 1), Status: "pending"},
		},
	}
	jBytes, _ := json.Marshal(jf)
	if err := os.WriteFile(outPath+".hyper.json", jBytes, 0o644); err != nil {
		t.Fatal(err)
	}

	emitter := newEmitter()
	eng := newTurboEngine(StartConfig{
		ID:             "res-1",
		URL:            redirSrv.URL + "/resumed.bin",
		FilePath:       outPath,
		SaveDir:        dir,
		FileName:       "resumed.bin",
		StateFilePath:  outPath + ".hyper.json",
		MaxConnections: 4,
		Headers:        map[string]string{"Cookie": "secret=123", "Authorization": "Bearer topsecret"},
		EnforceSafeURL: false,
	}, emitter)

	code := eng.Run()
	emitter.Close()
	if code != 0 {
		t.Fatalf("resume failed: exit %d err=%v", code, eng.fatalErr)
	}
	if leakedCookie.Load() {
		t.Fatalf("cross-origin redirect leaked Cookie or Authorization header!")
	}
	got, _ := os.ReadFile(outPath)
	if sha256Hex(got) != sha256Hex(payload) {
		t.Fatalf("resumed SHA-256 mismatch!")
	}
}

func TestTurboSpeedLimiterAndNonRange200(t *testing.T) {
	payload := makePayload(256*1024, 33)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", strconv.Itoa(len(payload)))
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(payload)
	}))
	defer srv.Close()

	dir := t.TempDir()
	outPath := filepath.Join(dir, "single.bin")
	emitter := newEmitter()
	eng := newTurboEngine(StartConfig{
		ID:              "single-1",
		URL:             srv.URL + "/single.bin",
		FilePath:        outPath,
		SaveDir:         dir,
		FileName:        "single.bin",
		StateFilePath:   outPath + ".hyper.json",
		MaxConnections:  8,
		InitialLimitBps: 512 * 1024, // 512 KB/s -> 256 KB takes ~0.35-0.5s
		EnforceSafeURL:  false,
	}, emitter)

	t0 := time.Now()
	code := eng.Run()
	elapsed := time.Since(t0)
	emitter.Close()
	if code != 0 {
		t.Fatalf("non-range download failed: %d %v", code, eng.fatalErr)
	}
	got, _ := os.ReadFile(outPath)
	if sha256Hex(got) != sha256Hex(payload) {
		t.Fatalf("non-range SHA-256 mismatch")
	}
	if elapsed < 180*time.Millisecond {
		t.Fatalf("speed limiter did not throttle transfer: elapsed=%v", elapsed)
	}
}
// [/VERIFIED-GOLDEN]
