package websocket

import (
	"errors"
	"net"
	"sync"
	"sync/atomic"
)

const maxConnectionsPerIP = 16

var errMaxConnectionsPerIP = errors.New("too many connections from this ip")

// Manager manages registering, unregistering, and signaling cleanup of client connections
type Manager struct {
	connections map[*Connection]bool
	count       atomic.Int64
	register    chan *Connection
	unregister  chan *Connection

	ipsMu sync.Mutex
	ips   map[string]int
}

func NewManager() *Manager {
	return &Manager{
		connections: make(map[*Connection]bool),
		register:    make(chan *Connection),
		unregister:  make(chan *Connection),
		ips:         make(map[string]int),
	}
}

func (m *Manager) Start() {
	for {
		select {
		case c := <-m.register:
			m.connections[c] = true
			m.count.Store(int64(len(m.connections)))
		case c := <-m.unregister:
			if _, ok := m.connections[c]; !ok {
				continue
			}
			delete(m.connections, c)
			m.count.Store(int64(len(m.connections)))
			close(c.doneChan)
		}
	}
}

func (m *Manager) ConnectionCount() int {
	return int(m.count.Load())
}

// Admit reserves a connection slot for ip, returning the func that frees it
func (m *Manager) Admit(ip string) (release func(), err error) {
	key := ipKey(ip)

	m.ipsMu.Lock()
	defer m.ipsMu.Unlock()

	if m.ips[key] >= maxConnectionsPerIP {
		return nil, errMaxConnectionsPerIP
	}

	m.ips[key]++

	return func() { m.release(key) }, nil
}

func (m *Manager) release(key string) {
	m.ipsMu.Lock()
	defer m.ipsMu.Unlock()

	m.ips[key]--
	if m.ips[key] == 0 {
		delete(m.ips, key)
	}
}

// ipKey groups ipv6 clients by /64, since a single host is typically assigned a whole /64
func ipKey(ip string) string {
	if host, _, err := net.SplitHostPort(ip); err == nil {
		ip = host
	}

	parsed := net.ParseIP(ip)
	if parsed == nil {
		return ip
	}

	if parsed.To4() == nil {
		return parsed.Mask(net.CIDRMask(64, 128)).String()
	}

	return parsed.String()
}
