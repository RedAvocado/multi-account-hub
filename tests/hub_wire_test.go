// scripts/build-upstream.py runs this against a disposable copy of the pinned proxy.
// The native builder sees its normal destination, but transport never dials.
package executor

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net/http"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/MoeForge/moego/ojson"
	"github.com/klauspost/compress/zstd"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/config"
	cliproxyauth "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/auth"
	cliproxyexecutor "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/executor"
	sdktranslator "github.com/router-for-me/CLIProxyAPI/v8/sdk/translator"
)

const hubWireMin = 256 << 10
const hubWireURL = "https://chatgpt.com/backend-api/codex/responses"

type hubWireTransport func(*http.Request) (*http.Response, error)

func (f hubWireTransport) Do(req *http.Request) (*http.Response, error) { return f(req) }

func hubWireFixture(t *testing.T, size int, varied bool) []byte {
	t.Helper()
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
	rng := rand.New(rand.NewPCG(1901, 912))
	var sample strings.Builder
	sample.Grow(size)
	for sample.Len() < size {
		if varied {
			fmt.Fprintf(&sample, "step=%d unit=%d elapsed=%d expected=%d build=", rng.IntN(9000), rng.IntN(800), rng.IntN(30000), rng.IntN(100))
			for range 28 {
				sample.WriteByte(alphabet[rng.IntN(len(alphabet))])
			}
			sample.WriteByte(' ')
		} else {
			for range 80 {
				sample.WriteByte(alphabet[rng.IntN(len(alphabet))])
			}
		}
	}
	doc := ojson.NewDocString(`{"model":"gpt-5.4","prompt_cache_key":"synthetic-session","stream":true,"input":[{"role":"user","content":""}]}`)
	extra := size - doc.Len()
	if extra < 0 {
		t.Fatal("fixture too small")
	}
	if err := doc.Set("input.0.content", sample.String()[:extra]); err != nil {
		t.Fatal(err)
	}
	p := doc.Bytes()
	if len(p) != size {
		t.Fatal("fixture target length")
	}
	return p
}

func hubWirePrepare(t *testing.T, e *CodexExecutor, p []byte) (*http.Request, *ojson.Doc) {
	t.Helper()
	doc := ojson.NewDoc(p)
	auth := &cliproxyauth.Auth{Metadata: map[string]any{"fixture": true}}
	req, err := e.prepareCodexHTTPRequestDocWithInputItems(t.Context(), sdktranslator.FormatOpenAIResponse, hubWireURL, cliproxyexecutor.Request{Payload: p}, doc, nil, auth)
	if err != nil {
		t.Fatal(err)
	}
	if req.Header.Get("Session-Id") != "synthetic-session" {
		t.Fatal("missing cache affinity header")
	}
	return req, doc
}

func hubWireRead(t *testing.T, req *http.Request) []byte {
	t.Helper()
	b, err := io.ReadAll(req.Body)
	errClose := req.Body.Close()
	if err != nil || errClose != nil || req.ContentLength != int64(len(b)) {
		t.Fatal("request read or length mismatch")
	}
	return b
}

func hubWireExecutor(enable bool) *CodexExecutor {
	return NewCodexExecutor(&config.Config{Codex: config.CodexConfig{
		UpstreamRequestCompression:         enable,
		UpstreamRequestCompressionMinBytes: hubWireMin,
	}})
}

func TestHubWireTransport(t *testing.T) {
	e := hubWireExecutor(true)
	decoder, err := zstd.NewReader(nil, zstd.WithDecoderConcurrency(1))
	if err != nil {
		t.Fatal(err)
	}
	defer decoder.Close()
	for _, size := range []int{8192, hubWireMin - 1, hubWireMin, 1 << 20} {
		p := hubWireFixture(t, size, true)
		for _, status := range []int{0, 200, 400, 401, 403, 408, 413, 415, 429, 500, 502, 503, 504} {
			req, doc := hubWirePrepare(t, e, p)
			calls := 0
			invoke := hubWireTransport(func(r *http.Request) (*http.Response, error) {
				calls++
				if calls > 2 || r.URL.String() != hubWireURL || r.Method != http.MethodPost || r.Header.Get("Session-Id") != "synthetic-session" {
					t.Fatal("retry or routing mismatch")
				}
				body := hubWireRead(t, r)
				compressed := size >= hubWireMin && calls == 1
				if (r.Header.Get("Content-Encoding") == "zstd") != compressed {
					t.Fatal("encoding mismatch")
				}
				if compressed {
					raw, errDecode := decoder.DecodeAll(body, nil)
					if errDecode != nil || len(body) >= len(raw) {
						t.Fatal("zstd readback failed")
					}
					body = raw
				}
				if !bytes.Equal(body, p) {
					t.Fatal("request changed")
				}
				if status == 0 {
					return nil, errors.New("simulated network failure")
				}
				return &http.Response{StatusCode: status, Header: make(http.Header), Body: io.NopCloser(strings.NewReader("{}"))}, nil
			})
			resp, errSend := doCodexRequestWithDoc(invoke, req, doc, nil, nil)
			if (status == 0) != (errSend != nil) {
				t.Fatal("network failure changed")
			}
			if status != 0 {
				if resp == nil || resp.StatusCode != status {
					t.Fatal("status changed")
				}
				if errClose := resp.Body.Close(); errClose != nil {
					t.Fatal(errClose)
				}
			}
			expected := 1
			if size >= hubWireMin && (status == 400 || status == 415) {
				expected = 2
			}
			if calls != expected {
				t.Fatalf("failed fallback count size=%d status=%d attempts=%d", size, status, calls)
			}
		}
	}
}

func TestHubWireCost(t *testing.T) {
	// Measure the same final request builder used for stream uploads, excluding
	// decoding and verification. Alternate plain/compressed order for paired runs.
	off, on := hubWireExecutor(false), hubWireExecutor(true)
	decoder, err := zstd.NewReader(nil, zstd.WithDecoderConcurrency(1))
	if err != nil {
		t.Fatal(err)
	}
	defer decoder.Close()
	for _, scenario := range []struct {
		size   int
		varied bool
	}{{8192, true}, {hubWireMin, true}, {1 << 20, true}, {4 << 20, true}, {1 << 20, false}} {
		p := hubWireFixture(t, scenario.size, scenario.varied)
		times := [2][]float64{}
		sizes := [2]int{}
		for i := 0; i < 10; i++ {
			for j := 0; j < 2; j++ {
				k := (i + j) % 2
				e := []*CodexExecutor{off, on}[k]
				start := time.Now()
				req, doc := hubWirePrepare(t, e, p)
				elapsed := float64(time.Since(start)) / float64(time.Millisecond)
				if i >= 2 {
					times[k] = append(times[k], elapsed)
				}
				if !bytes.Equal(p, doc.Bytes()) {
					t.Fatal("semantic body changed")
				}
				body := hubWireRead(t, req)
				sizes[k] = len(body)
				if req.Header.Get("Content-Encoding") == "zstd" {
					decoded, errDecode := decoder.DecodeAll(body, nil)
					if errDecode != nil || !bytes.Equal(decoded, p) {
						t.Fatal("zstd mismatch")
					}
				} else if !bytes.Equal(body, p) {
					t.Fatal("uncompressed mismatch")
				}
			}
		}
		for _, v := range times {
			sort.Float64s(v)
		}
		base, enabled := (times[0][3]+times[0][4])/2, (times[1][3]+times[1][4])/2
		// One request's serialization bound. A shared connection may see far less bandwidth.
		saved := float64(sizes[0]-sizes[1]) * 8 / 1000
		t.Logf("WIRE fixtureVaried=%t bytes=%d output=%d plainMedianMs=%.3f enabledMedianMs=%.3f serialSavingsMs840=%.3f serialSavingsMs100=%.3f", scenario.varied, sizes[0], sizes[1], base, enabled, saved/840, saved/100)
	}
}
