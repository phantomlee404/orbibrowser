package orbibrowser

import (
	"context"
	"testing"
	"time"
)

func TestLaunchBudget(t *testing.T) {
	now := time.Now()
	for _, tc := range []struct {
		translated bool
		startup    time.Duration
		socket     time.Duration
	}{
		{false, 60 * time.Second, 90 * time.Second},
		{true, 150 * time.Second, 150 * time.Second},
	} {
		if launchTimeout(tc.translated) != tc.startup {
			t.Fatal("wrong launch budget")
		}
		ctx, cancel := context.WithDeadline(context.Background(), now.Add(tc.startup))
		got := coreDeadline(ctx, "browser.launch", now)
		closeLimit := coreDeadline(ctx, "browser.close", now)
		cancel()
		if !got.Equal(now.Add(tc.socket)) || !closeLimit.Equal(now.Add(90*time.Second)) {
			t.Fatal("unexpected RPC deadline")
		}
	}
	parent, stop := context.WithDeadline(context.Background(), now.Add(5*time.Second))
	defer stop()
	ctx, cancel := context.WithTimeout(parent, launchTimeout(true))
	defer cancel()
	if d, ok := ctx.Deadline(); !ok || !d.Equal(now.Add(5*time.Second)) {
		t.Fatal("lost caller deadline")
	}
}
