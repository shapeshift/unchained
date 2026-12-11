package cosmossdk

import (
	"sync"
	"time"
)

const maxStartBackoff = 30 * time.Second

// Connector starts a websocket client in the background and stops it without racing an in-flight start
type Connector struct {
	start   func() error
	stop    func() error
	m       sync.Mutex
	started bool
	stopped chan struct{}
}

func NewConnector(start, stop func() error) *Connector {
	return &Connector{start: start, stop: stop, stopped: make(chan struct{})}
}

// Connect retries start with backoff until it succeeds, returning false if stopped first
func (c *Connector) Connect() bool {
	for backoff := time.Second; ; backoff = min(2*backoff, maxStartBackoff) {
		err := c.start()
		if err == nil {
			return c.markStarted()
		}

		logger.Errorf("failed to start websocket client, retrying in %s: %v", backoff, err)

		select {
		case <-c.stopped:
			return false
		case <-time.After(backoff):
		}
	}
}

func (c *Connector) markStarted() bool {
	c.m.Lock()
	defer c.m.Unlock()

	select {
	case <-c.stopped:
		if err := c.stop(); err != nil {
			logger.Errorf("failed to stop the websocket client: %v", err)
		}
		return false
	default:
		c.started = true
		return true
	}
}

func (c *Connector) Stop() error {
	c.m.Lock()
	defer c.m.Unlock()

	select {
	case <-c.stopped:
		return nil
	default:
		close(c.stopped)
	}

	if !c.started {
		return nil
	}

	return c.stop()
}
