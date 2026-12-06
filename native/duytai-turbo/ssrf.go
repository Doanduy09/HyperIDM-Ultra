// [VERIFIED-GOLDEN: part1-native-turbo-ssrf-redirect | 2026-12-06 | DO NOT MODIFY UNLESS TARGETED]
package main

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

var (
	nat64Prefix  = netip.MustParsePrefix("64:ff9b::/96")
	nat64Local   = netip.MustParsePrefix("64:ff9b:1::/48")
	cgnatPrefix  = netip.MustParsePrefix("100.64.0.0/10")
	benchPrefix  = netip.MustParsePrefix("198.18.0.0/15")
	zeroPrefixV4 = netip.MustParsePrefix("0.0.0.0/8")
)

func isDisallowedIP(ip net.IP) bool {
	if ip == nil {
		return true
	}
	addr, ok := netip.AddrFromSlice(ip)
	if !ok {
		return true
	}
	addr = addr.Unmap()
	if !addr.IsValid() || addr.IsLoopback() || addr.IsPrivate() ||
		addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast() ||
		addr.IsMulticast() || addr.IsUnspecified() || addr.IsInterfaceLocalMulticast() {
		return true
	}
	if addr.Is4() {
		if cgnatPrefix.Contains(addr) || benchPrefix.Contains(addr) || zeroPrefixV4.Contains(addr) {
			return true
		}
		b := addr.As4()
		if b[0] >= 240 {
			return true
		}
		return false
	}
	if nat64Prefix.Contains(addr) || nat64Local.Contains(addr) {
		b := addr.As16()
		embedded := net.IPv4(b[12], b[13], b[14], b[15])
		if isDisallowedIP(embedded) {
			return true
		}
	}
	return false
}

func isHostPublic(rawURL string) bool {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return false
	}
	host := strings.Trim(strings.ToLower(u.Hostname()), "[]")
	if host == "" || host == "localhost" || strings.HasSuffix(host, ".localhost") || strings.HasSuffix(host, ".local") {
		return false
	}
	if ip := net.ParseIP(host); ip != nil {
		return !isDisallowedIP(ip)
	}
	return true
}

func urlOrigin(rawURL string) string {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || u.Scheme == "" || u.Host == "" {
		return ""
	}
	scheme := strings.ToLower(u.Scheme)
	host := strings.ToLower(u.Hostname())
	port := u.Port()
	if (scheme == "http" && port == "80") || (scheme == "https" && port == "443") {
		port = ""
	}
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	if port != "" {
		return scheme + "://" + host + ":" + port
	}
	return scheme + "://" + host
}

func stripSensitiveHeaders(dst http.Header, fromOrigin, targetURL string) {
	targetOrigin := urlOrigin(targetURL)
	if fromOrigin == "" || targetOrigin == "" || fromOrigin == targetOrigin {
		return
	}
	for k := range dst {
		low := strings.ToLower(k)
		switch low {
		case "cookie", "authorization", "proxy-authorization", "x-auth-token", "x-api-key":
			dst.Del(k)
		case "referer":
			if ref := dst.Get(k); ref != "" {
				ru, err1 := url.Parse(ref)
				tu, err2 := url.Parse(targetURL)
				if err1 != nil || err2 != nil || (strings.EqualFold(ru.Scheme, "https") && strings.EqualFold(tu.Scheme, "http")) {
					dst.Del(k)
				} else {
					dst.Set(k, ru.Scheme+"://"+ru.Host+"/")
				}
			}
		}
	}
}

type dnsCacheEntry struct {
	ips       []net.IP
	expiresAt time.Time
}

type safeDialer struct {
	enforceSafe  bool
	mu           sync.Mutex
	cache        map[string]dnsCacheEntry
	seenIPs      map[string]struct{}
	badUntil     map[string]time.Time
	ipv6FailedAt time.Time
	dialSeq      atomic.Uint64
	baseDialer   *net.Dialer
}

func newSafeDialer(enforceSafe bool) *safeDialer {
	return &safeDialer{
		enforceSafe: enforceSafe,
		cache:       make(map[string]dnsCacheEntry),
		seenIPs:     make(map[string]struct{}),
		badUntil:    make(map[string]time.Time),
		baseDialer: &net.Dialer{
			Timeout:   12 * time.Second,
			KeepAlive: 20 * time.Second,
			DualStack: true,
		},
	}
}

// reportBadIP temporarily quarantines a stalling/failing CDN edge IP so subsequent dials route to healthy edges.
func (d *safeDialer) reportBadIP(ip string) {
	if ip == "" {
		return
	}
	d.mu.Lock()
	d.badUntil[ip] = time.Now().Add(15 * time.Second)
	d.mu.Unlock()
}

func (d *safeDialer) getRecordedIPs() []string {
	d.mu.Lock()
	defer d.mu.Unlock()
	out := make([]string, 0, len(d.seenIPs))
	for ip := range d.seenIPs {
		out = append(out, ip)
	}
	return out
}

func (d *safeDialer) resolveVetted(ctx context.Context, host string) ([]net.IP, error) {
	cleanHost := strings.Trim(host, "[]")
	if ip := net.ParseIP(cleanHost); ip != nil {
		if d.enforceSafe && isDisallowedIP(ip) {
			return nil, fmt.Errorf("SSRF blocked private/local IP: %s", cleanHost)
		}
		return []net.IP{ip}, nil
	}

	d.mu.Lock()
	if ent, ok := d.cache[cleanHost]; ok && time.Now().Before(ent.expiresAt) && len(ent.ips) > 0 {
		ips := make([]net.IP, len(ent.ips))
		copy(ips, ent.ips)
		d.mu.Unlock()
		return ips, nil
	}
	d.mu.Unlock()

	resolveCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	addrs, err := net.DefaultResolver.LookupIPAddr(resolveCtx, cleanHost)
	if err != nil {
		return nil, err
	}
	if len(addrs) == 0 {
		return nil, fmt.Errorf("no IP addresses for host %s", cleanHost)
	}

	// Interleave IPv6 and IPv4 vetted addresses for Happy Eyeballs dual-stack racing.
	var v4, v6 []net.IP
	for _, a := range addrs {
		if d.enforceSafe && isDisallowedIP(a.IP) {
			return nil, fmt.Errorf("SSRF blocked resolved IP %s for host %s", a.IP.String(), cleanHost)
		}
		if a.IP.To4() != nil {
			v4 = append(v4, a.IP)
		} else {
			v6 = append(v6, a.IP)
		}
	}
	var merged []net.IP
	maxLen := len(v4)
	if len(v6) > maxLen {
		maxLen = len(v6)
	}
	for i := 0; i < maxLen; i++ {
		if i < len(v4) {
			merged = append(merged, v4[i])
		}
		if i < len(v6) {
			merged = append(merged, v6[i])
		}
	}
	if len(merged) == 0 {
		return nil, fmt.Errorf("no permitted IP addresses for host %s", cleanHost)
	}

	d.mu.Lock()
	d.cache[cleanHost] = dnsCacheEntry{ips: merged, expiresAt: time.Now().Add(30 * time.Second)}
	d.mu.Unlock()
	return merged, nil
}

// DialContext resolves DNS once, vets every address against SSRF policy, and races up to 2 candidates
// (Happy Eyeballs IPv4/IPv6) by numeric IP so DNS rebinding is impossible.
func (d *safeDialer) DialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	ips, err := d.resolveVetted(ctx, host)
	if err != nil {
		return nil, err
	}

	dialOne := func(c context.Context, ip net.IP) (net.Conn, error) {
		target := net.JoinHostPort(ip.String(), port)
		conn, err := d.baseDialer.DialContext(c, network, target)
		if err == nil {
			if tc, ok := conn.(*net.TCPConn); ok {
				// CRITICAL: Do NOT call SetReadBuffer on Windows — setting SO_RCVBUF disables
				// Windows TCP Receive Window Auto-Tuning (up to 16MB RWIN) and caps single-stream speed by ~3x!
				_ = tc.SetNoDelay(true)
				_ = tc.SetKeepAlive(true)
				_ = tc.SetKeepAlivePeriod(15 * time.Second)
			}
			d.mu.Lock()
			if len(d.seenIPs) < 32 {
				d.seenIPs[ip.String()] = struct{}{}
			}
			d.mu.Unlock()
		} else if !errors.Is(err, context.Canceled) && c.Err() == nil {
			// Only quarantine real dial failures, never Happy Eyeballs race cancellations!
			d.mu.Lock()
			if ip.To4() == nil {
				d.ipv6FailedAt = time.Now()
			}
			d.badUntil[ip.String()] = time.Now().Add(15 * time.Second)
			d.mu.Unlock()
		}
		return conn, err
	}

	// Filter out unreachable IPv6 (60s cache) and temporarily quarantined failing edge IPs (15s cache).
	now := time.Now()
	d.mu.Lock()
	skipV6 := !d.ipv6FailedAt.IsZero() && now.Sub(d.ipv6FailedAt) < 60*time.Second
	var healthy []net.IP
	for _, ip := range ips {
		if skipV6 && ip.To4() == nil {
			continue
		}
		if until, bad := d.badUntil[ip.String()]; bad && now.Before(until) {
			continue
		}
		healthy = append(healthy, ip)
	}
	d.mu.Unlock()
	if len(healthy) > 0 {
		ips = healthy
	} else if skipV6 {
		var v4Only []net.IP
		for _, ip := range ips {
			if ip.To4() != nil {
				v4Only = append(v4Only, ip)
			}
		}
		if len(v4Only) > 0 {
			ips = v4Only
		}
	}

	// Single IP: dial directly.
	if len(ips) == 1 {
		return dialOne(ctx, ips[0])
	}

	// Multi-IP Bounded Edge Rotation: fan out parallel workers across ALL vetted CDN edge IPs
	// instead of hammering ips[0], while preserving Happy Eyeballs 150ms fallback to an alternate IP/family.
	seq := d.dialSeq.Add(1) - 1
	startIdx := int(seq % uint64(len(ips)))
	primary := ips[startIdx]
	var fallback net.IP
	for off := 1; off < len(ips); off++ {
		cand := ips[(startIdx+off)%len(ips)]
		if (cand.To4() == nil) != (primary.To4() == nil) {
			fallback = cand
			break
		}
	}
	if fallback == nil {
		fallback = ips[(startIdx+1)%len(ips)]
	}

	type dialRes struct {
		conn net.Conn
		err  error
	}
	raceCtx, cancelRace := context.WithCancel(ctx)
	defer cancelRace()
	ch := make(chan dialRes, 2)

	go func() {
		c, e := dialOne(raceCtx, primary)
		ch <- dialRes{c, e}
	}()

	timer := time.NewTimer(150 * time.Millisecond)
	defer timer.Stop()
	var firstErr error
	startedFallback := false
	pending := 1

	for pending > 0 {
		select {
		case res := <-ch:
			pending--
			if res.err == nil && res.conn != nil {
				cancelRace()
				if pending > 0 {
					go func() {
						if extra := <-ch; extra.conn != nil {
							_ = extra.conn.Close()
						}
					}()
				}
				return res.conn, nil
			}
			if firstErr == nil {
				firstErr = res.err
			}
			if !startedFallback {
				startedFallback = true
				pending++
				go func() {
					c, e := dialOne(raceCtx, fallback)
					ch <- dialRes{c, e}
				}()
			}
		case <-timer.C:
			if !startedFallback {
				startedFallback = true
				pending++
				go func() {
					c, e := dialOne(raceCtx, fallback)
					ch <- dialRes{c, e}
				}()
			}
		case <-ctx.Done():
			cancelRace()
			return nil, ctx.Err()
		}
	}
	if firstErr != nil {
		return nil, firstErr
	}
	return nil, errors.New("all vetted CDN dial attempts failed")
}

func makeRedirectChecker(initialOrigin string, origHeaders http.Header, enforceSafe bool) func(req *http.Request, via []*http.Request) error {
	return func(req *http.Request, via []*http.Request) error {
		if len(via) >= 10 {
			return errors.New("too many redirects (>10)")
		}
		scheme := strings.ToLower(req.URL.Scheme)
		if scheme != "http" && scheme != "https" {
			return fmt.Errorf("blocked redirect to non-http(s) scheme: %s", scheme)
		}
		if enforceSafe && !isHostPublic(req.URL.String()) {
			return fmt.Errorf("SSRF blocked redirect to private/local host: %s", req.URL.Hostname())
		}
		// Never leak Go's auto-generated Referer with signed query params across redirects.
		req.Header.Del("Referer")
		// Copy safe headers from original request and scrub sensitive ones if origin changed.
		nextOrigin := urlOrigin(req.URL.String())
		for k, vals := range origHeaders {
			low := strings.ToLower(k)
			if low == "host" || low == "range" || low == "if-range" || low == "accept-encoding" {
				continue
			}
			if initialOrigin != "" && nextOrigin != "" && initialOrigin != nextOrigin {
				if low == "cookie" || low == "authorization" || low == "proxy-authorization" || low == "x-auth-token" || low == "x-api-key" {
					continue
				}
				if low == "referer" {
					if len(vals) > 0 {
						if ru, err := url.Parse(vals[0]); err == nil {
							if !(strings.EqualFold(ru.Scheme, "https") && scheme == "http") {
								req.Header.Set("Referer", ru.Scheme+"://"+ru.Host+"/")
							}
						}
					}
					continue
				}
			}
			req.Header[k] = append([]string(nil), vals...)
		}
		stripSensitiveHeaders(req.Header, initialOrigin, req.URL.String())
		return nil
	}
}
// [/VERIFIED-GOLDEN]
