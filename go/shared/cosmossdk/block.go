package cosmossdk

import (
	"sync"
	"time"

	"github.com/pkg/errors"
)

const (
	monitorInterval    = 30 * time.Second
	latestStaleAfter   = time.Minute
	rpcLiveWithin      = 2 * latestStaleAfter
	wsStallLimit       = 5 * time.Minute
	upstreamStallLimit = 15 * time.Minute
)

type ResultBlock struct {
	Height int64     `json:"height"`
	Time   time.Time `json:"time"`
	Hash   string    `json:"hash"`
}

type BlockFetcher interface {
	GetBlock(height *int) (*ResultBlock, error)
}

type BlockService struct {
	latest           *BlockResponse
	blocks           map[int]*BlockResponse
	m                sync.RWMutex
	httpClient       BlockFetcher
	latestAdvancedAt time.Time
	wsHeight         int
	wsAdvancedAt     time.Time
}

func NewBlockService(httpClient BlockFetcher) (*BlockService, error) {
	s := &BlockService{
		blocks:     make(map[int]*BlockResponse),
		httpClient: httpClient,
	}

	block, err := s.fetchLatest()
	if err != nil {
		return nil, err
	}

	s.writeBlock(block, true)
	s.wsAdvancedAt = time.Now()

	return s, nil
}

func newBlockResponse(result *ResultBlock) *BlockResponse {
	return &BlockResponse{
		Height:    int(result.Height),
		Hash:      result.Hash,
		Timestamp: int(result.Time.Unix()),
	}
}

func (s *BlockService) WriteWSBlock(block *BlockResponse) {
	s.m.Lock()
	s.writeBlockLocked(block, true)
	if block.Height > s.wsHeight {
		s.wsHeight = block.Height
		s.wsAdvancedAt = time.Now()
	}
	s.m.Unlock()
}

func (s *BlockService) writeBlock(block *BlockResponse, latest bool) {
	s.m.Lock()
	s.writeBlockLocked(block, latest)
	s.m.Unlock()
}

func (s *BlockService) writeBlockLocked(block *BlockResponse, latest bool) {
	if latest && (s.latest == nil || block.Height > s.latest.Height) {
		s.latest = block
		s.latestAdvancedAt = time.Now()
	}
	s.blocks[block.Height] = block
}

func (s *BlockService) LatestHeight() int {
	s.m.RLock()
	defer s.m.RUnlock()

	return s.latest.Height
}

func (s *BlockService) ReadBlock(height int) (*BlockResponse, bool) {
	s.m.RLock()
	block, ok := s.blocks[height]
	s.m.RUnlock()
	return block, ok
}

func (s *BlockService) GetBlock(height int) (*BlockResponse, error) {
	if block, ok := s.ReadBlock(height); ok {
		return block, nil
	}

	result, err := s.httpClient.GetBlock(&height)
	if err != nil {
		return nil, errors.WithStack(err)
	}

	block := newBlockResponse(result)

	s.writeBlock(block, false)

	return block, nil
}

func (s *BlockService) fetchLatest() (*BlockResponse, error) {
	result, err := s.httpClient.GetBlock(nil)
	if err != nil {
		return nil, errors.WithStack(err)
	}

	return newBlockResponse(result), nil
}

// MonitorLatest keeps the latest block fresh over rpc while the websocket recovers, and reports an error once recovery has failed
func (s *BlockService) MonitorLatest(errChan chan<- error) {
	ticker := time.NewTicker(monitorInterval)
	defer ticker.Stop()

	for range ticker.C {
		if err := s.checkLatest(); err != nil {
			select {
			case errChan <- err:
			default:
			}

			return
		}
	}
}

func (s *BlockService) checkLatest() error {
	s.m.RLock()
	latestStale := time.Since(s.latestAdvancedAt) >= latestStaleAfter
	s.m.RUnlock()

	if latestStale {
		block, err := s.fetchLatest()
		if err != nil {
			logger.Errorf("failed to refresh latest block: %+v", err)
		} else {
			s.writeBlock(block, true)
		}
	}

	s.m.RLock()
	height, latestAdvancedAt := s.latest.Height, s.latestAdvancedAt
	wsHeight, wsAdvancedAt := s.wsHeight, s.wsAdvancedAt
	s.m.RUnlock()

	latestAge, wsAge := time.Since(latestAdvancedAt), time.Since(wsAdvancedAt)

	if wsAge < wsStallLimit {
		return nil
	}

	if height > wsHeight && latestAge < rpcLiveWithin {
		return errors.Errorf("websocket stalled at block %d since %s while rpc is at block %d", wsHeight, wsAdvancedAt.Format(time.RFC3339), height)
	}

	err := errors.Errorf("upstream stalled at block %d since %s", height, latestAdvancedAt.Format(time.RFC3339))
	if latestAge >= upstreamStallLimit {
		return err
	}

	logger.Error(err)

	return nil
}
