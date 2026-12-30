package orbibrowser

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"net"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var serverURL = regexp.MustCompile(`^(tcp|tls)://([A-Za-z0-9.-]+):([1-9][0-9]{0,4})$`)
var routeQuery = regexp.MustCompile(`/\?port=[1-9][0-9]{0,4}&id=[a-f0-9]{32}$`)

func serverAddress(url string) (string, bool, error) {
	m := serverURL.FindStringSubmatch(url)
	if m == nil {
		return "", false, errors.New("INVALID_CORE_URL")
	}
	if _, err := strconv.ParseUint(m[3], 10, 16); err != nil {
		return "", false, errors.New("INVALID_CORE_URL")
	}
	if m[1] == "tcp" && m[2] != "127.0.0.1" {
		return "", false, errors.New("TLS_REQUIRED")
	}
	return m[2] + ":" + m[3], m[1] == "tls", nil
}
func dialServer(ctx context.Context, url string) (net.Conn, error) {
	addr, secure, e := serverAddress(url)
	if e != nil {
		return nil, e
	}
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	var c net.Conn
	if secure {
		cfg := &tls.Config{MinVersion: tls.VersionTLS12}
		if file := os.Getenv("ORBI_SERVER_CA"); file != "" {
			pem, err := os.ReadFile(file)
			if err != nil {
				return nil, err
			}
			cfg.RootCAs, err = x509.SystemCertPool()
			if err != nil {
				return nil, err
			}
			if !cfg.RootCAs.AppendCertsFromPEM(pem) {
				return nil, errors.New("INVALID_SERVER_CA")
			}
		}
		c, e = (&tls.Dialer{Config: cfg}).DialContext(ctx, "tcp", addr)
	} else {
		c, e = (&net.Dialer{}).DialContext(ctx, "tcp", addr)
	}
	if e != nil {
		return nil, e
	}
	c.SetWriteDeadline(time.Now().Add(5 * time.Second))
	if _, e = c.Write([]byte("ORBI")); e != nil {
		c.Close()
		return nil, e
	}
	return c, nil
}
func routeServer(b *Instance, server string) error {
	a, s, e := serverAddress(server)
	if e != nil {
		return e
	}
	q := routeQuery.FindString(b.WSEndpoint)
	if q == "" {
		return errors.New("INVALID_ROUTE")
	}
	suffix := "://" + a + q
	if s {
		suffix = "s" + suffix
	}
	b.CDPURL = "http" + strings.TrimSuffix(suffix, q) + "/cdp/" + strings.Replace(strings.TrimPrefix(q, "/?port="), "&id=", "/", 1)
	b.WSEndpoint = "ws" + suffix
	return nil
}

// ConnectServer reconnects to a named detached instance on an explicit server.
func ConnectServer(profile, server string) (*Instance, error) {
	if _, _, e := serverAddress(server); e != nil {
		return nil, e
	}
	return requestAt(context.Background(), "browser.connect", object{"profile": profile}, nil, "", true, server)
}
func serverGreeting(server string) object {
	req := coreGreeting()
	if server != "" {
		req["token"] = os.Getenv("ORBI_SERVER_TOKEN")
	}
	return req
}
