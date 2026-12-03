package websocket

import (
	"encoding/json"
	"fmt"
	"strings"
	"sync"
)

const (
	maxSubscriptionsPerConnection = 250
	maxAddressesPerConnection     = 10000
	maxAddressLength              = 128
)

type Registrar interface {
	Subscribe(clientID string, subscriptionID string, addrs []string, msg chan<- []byte) error
	Unsubscribe(clientID string, subscriptionID string, addrs []string, msg chan<- []byte)
	Publish(addrs []string, data interface{})
}

type Registry struct {
	m sync.RWMutex
	// clientID to subscriptionID to addresses
	clients map[string]map[string]map[string]struct{}
	// addresses to ID to msgChan
	addresses map[string]map[string]chan<- []byte
}

func NewRegistry() *Registry {
	return &Registry{
		clients:   make(map[string]map[string]map[string]struct{}),
		addresses: make(map[string]map[string]chan<- []byte),
	}
}

func toID(clientID string, subscriptionID string) string {
	return fmt.Sprintf("%s:%s", clientID, subscriptionID)
}

func fromID(id string) (string, string) {
	parts := strings.SplitN(id, ":", 2)
	return parts[0], parts[1]
}

// Subscribe addresses to a client with a dedicated msgChan, registering nothing if any limit is exceeded
func (r *Registry) Subscribe(clientID string, subscriptionID string, addrs []string, msgChan chan<- []byte) error {
	id := toID(clientID, subscriptionID)

	if subscriptionID == "" {
		return fmt.Errorf("subscriptionId required")
	}

	if len(addrs) == 0 {
		return fmt.Errorf("addresses required")
	}

	r.m.Lock()
	defer r.m.Unlock()

	subscriptions := r.clients[clientID]
	subscription, exists := subscriptions[subscriptionID]

	if !exists && len(subscriptions) >= maxSubscriptionsPerConnection {
		return fmt.Errorf("subscriptions max %d", maxSubscriptionsPerConnection)
	}

	newAddrs := make(map[string]struct{})
	for _, addr := range addrs {
		if len(addr) > maxAddressLength {
			return fmt.Errorf("address length max %d", maxAddressLength)
		}
		if _, ok := subscription[addr]; !ok {
			newAddrs[addr] = struct{}{}
		}
	}

	connectionAddrs := len(newAddrs)
	for _, s := range subscriptions {
		connectionAddrs += len(s)
	}

	if connectionAddrs > maxAddressesPerConnection {
		return fmt.Errorf("addresses per connection max %d", maxAddressesPerConnection)
	}

	if subscriptions == nil {
		subscriptions = make(map[string]map[string]struct{})
		r.clients[clientID] = subscriptions
	}

	if subscription == nil {
		subscription = make(map[string]struct{})
		subscriptions[subscriptionID] = subscription
	}

	for addr := range newAddrs {
		if _, ok := r.addresses[addr]; !ok {
			r.addresses[addr] = make(map[string]chan<- []byte)
		}

		subscription[addr] = struct{}{}
		r.addresses[addr][id] = msgChan
	}

	return nil
}

// Unsubscribe addresses from a client subscription, or from every subscription of the client if subscriptionID is empty.
// If no addresses are provided, the subscription is removed with all of its addresses.
func (r *Registry) Unsubscribe(clientID string, subscriptionID string, addrs []string, msgChan chan<- []byte) {
	r.m.Lock()
	defer r.m.Unlock()

	if subscriptionID != "" {
		r.unsubscribe(clientID, subscriptionID, addrs)
		return
	}

	for subscriptionID := range r.clients[clientID] {
		r.unsubscribe(clientID, subscriptionID, addrs)
	}
}

func (r *Registry) unsubscribe(clientID string, subscriptionID string, addrs []string) {
	id := toID(clientID, subscriptionID)

	subscription, ok := r.clients[clientID][subscriptionID]
	if !ok {
		return
	}

	unregister := func(addr string) {
		// unregister address from client
		delete(subscription, addr)

		// unregister client from address
		delete(r.addresses[addr], id)

		// delete address from registry if no clients are registered anymore
		if len(r.addresses[addr]) == 0 {
			delete(r.addresses, addr)
		}
	}

	if len(addrs) == 0 {
		for addr := range subscription {
			unregister(addr)
		}
	} else {
		for _, addr := range addrs {
			unregister(addr)
		}
	}

	if len(subscription) == 0 {
		delete(r.clients[clientID], subscriptionID)
		if len(r.clients[clientID]) == 0 {
			delete(r.clients, clientID)
		}
	}
}

// Publish message to all clients subscribed to any of the addresses provided
func (r *Registry) Publish(addrs []string, data interface{}) {
	// held while sending, so a client can't unsubscribe and close its msgChan mid publish
	r.m.RLock()
	defer r.m.RUnlock()

	for _, addr := range addrs {
		if _, ok := r.addresses[addr]; !ok {
			continue
		}

		for id, msgChan := range r.addresses[addr] {
			_, subscriptionID := fromID(id)

			logger.Debugf("Publish: subscriptionID: %s, address: %s", subscriptionID, addr)

			msg, err := json.Marshal(MessageResponse{Address: addr, Data: data, SubscriptionID: subscriptionID})
			if err != nil {
				logger.Errorf("failed to marshal tx message: %v", err)
				continue
			}

			select {
			case msgChan <- msg:
			default: // drop for slow clients; a stalled write closes the conn
			}
		}
	}
}
