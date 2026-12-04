package cosmossdk

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"strconv"
	"time"

	"github.com/gorilla/mux"
	ws "github.com/gorilla/websocket"
	"github.com/pkg/errors"
	"github.com/shapeshift/unchained/shared/api"
	"github.com/shapeshift/unchained/shared/websocket"
)

const (
	GRACEFUL_SHUTDOWN            = 15 * time.Second
	DEFAULT_PAGE_SIZE_VALIDATORS = 100
	DEFAULT_PAGE_SIZE_TX_HISTORY = 10
	MAX_PAGE_SIZE_TX_HISTORY     = 100
)

var (
	txidPattern = regexp.MustCompile(`^(0x)?[0-9a-fA-F]{64}$`)

	upgrader = ws.Upgrader{
		ReadBufferSize:  1024,
		WriteBufferSize: 1024,
		CheckOrigin: func(r *http.Request) bool {
			return true
		},
	}
)

type API struct {
	handler RouteHandler
	manager *websocket.Manager
	server  *http.Server
}

func New(handler RouteHandler, manager *websocket.Manager, server *http.Server) *API {
	a := &API{
		handler: handler,
		manager: manager,
		server:  server,
	}

	return a
}

func (a *API) Serve(errChan chan<- error) {
	logger.Info("serving application")

	if err := a.handler.StartWebsocket(); err != nil {
		errChan <- errors.Wrap(err, "error starting websocket")
	}

	go a.manager.Start()

	if err := a.server.ListenAndServe(); err != nil {
		errChan <- errors.Wrap(err, "error serving application")
	}
}

func (a *API) Shutdown() {
	ctx, cancel := context.WithTimeout(context.Background(), GRACEFUL_SHUTDOWN)
	defer cancel()

	a.handler.StopWebsocket()

	if err := a.server.Shutdown(ctx); err != nil {
		logger.Errorf("error shutting down server: %+v", err)
	}
}

func (a *API) Root(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("Upgrade") == "websocket" {
		a.Websocket(w, r)
		return
	}

	api.DocsRedirect(w, r)
}

func (a *API) ValidatePagingParams(w http.ResponseWriter, r *http.Request, defaultPageSize int, maxPageSize *int) (string, int, error) {
	cursor := r.URL.Query().Get("cursor")

	if cursor != "" {
		c := &Cursor{}
		if err := c.Decode(cursor); err != nil {
			api.HandleError(w, http.StatusBadRequest, "invalid cursor")
			return cursor, 0, fmt.Errorf("invalid cursor: %w", err)
		}

		// reject nil state entries to avoid a downstream nil pointer dereference
		for source, state := range c.State {
			if state == nil {
				api.HandleError(w, http.StatusBadRequest, "invalid cursor")
				return cursor, 0, fmt.Errorf("invalid cursor: nil state for source %q", source)
			}
		}
	}

	pageSizeQ := r.URL.Query().Get("pageSize")
	if pageSizeQ == "" {
		pageSizeQ = strconv.Itoa(defaultPageSize)
	}

	pageSize, err := strconv.Atoi(pageSizeQ)
	if err != nil {
		api.HandleError(w, http.StatusBadRequest, err.Error())
		return cursor, 0, fmt.Errorf("error parsing page size: %w", err)
	}

	if maxPageSize != nil {
		if pageSize > MAX_PAGE_SIZE_TX_HISTORY {
			api.HandleError(w, http.StatusBadRequest, fmt.Sprintf("max page size is %d", MAX_PAGE_SIZE_TX_HISTORY))
			return cursor, 0, fmt.Errorf("page size max is %d", MAX_PAGE_SIZE_TX_HISTORY)
		}
	}

	if pageSize == 0 {
		api.HandleError(w, http.StatusBadRequest, "page size cannot be 0")
		return cursor, 0, fmt.Errorf("page size cannot be 0")
	}

	return cursor, pageSize, nil
}

func (a *API) Websocket(w http.ResponseWriter, r *http.Request) {
	release, err := a.manager.Admit(api.ClientIP(r))
	if err != nil {
		api.HandleError(w, http.StatusTooManyRequests, err.Error())
		return
	}

	// Upgrade has already written the error response on failure
	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		release()
		return
	}

	websocket.NewConnection(conn, a.handler.WebsocketRegistrar(), a.manager, release).Start()
}

func (a *API) Info(w http.ResponseWriter, r *http.Request) {
	info, err := a.handler.GetInfo()
	if err != nil {
		api.HandleError(w, http.StatusInternalServerError, err.Error())
		return
	}

	api.HandleResponse(w, http.StatusOK, info)
}

func (a *API) Account(w http.ResponseWriter, r *http.Request) {
	// pubkey validated by ValidatePubkey middleware
	pubkey := mux.Vars(r)["pubkey"]

	account, err := a.handler.GetAccount(pubkey)
	if err != nil {
		api.HandleError(w, http.StatusInternalServerError, err.Error())
		return
	}

	api.HandleResponse(w, http.StatusOK, account)
}

func (a *API) TxHistory(w http.ResponseWriter, r *http.Request) {
	// pubkey validated by ValidatePubkey middleware
	pubkey := mux.Vars(r)["pubkey"]

	maxPageSize := MAX_PAGE_SIZE_TX_HISTORY
	cursor, pageSize, err := a.ValidatePagingParams(w, r, DEFAULT_PAGE_SIZE_TX_HISTORY, &maxPageSize)
	if err != nil {
		return
	}

	txHistory, err := a.handler.GetTxHistory(pubkey, cursor, pageSize)
	if err != nil {
		api.HandleError(w, http.StatusInternalServerError, err.Error())
		return
	}

	api.HandleResponse(w, http.StatusOK, txHistory)
}

func (a *API) Tx(w http.ResponseWriter, r *http.Request) {
	txid, ok := mux.Vars(r)["txid"]
	if !ok || txid == "" {
		api.HandleError(w, http.StatusBadRequest, "txid required")
		return
	}

	if !txidPattern.MatchString(txid) {
		api.HandleError(w, http.StatusBadRequest, fmt.Sprintf("invalid txid: %s", txid))
		return
	}

	tx, err := a.handler.GetTx(txid)
	if err != nil {
		status := http.StatusInternalServerError
		if errors.Is(err, ErrNotFound) {
			status = http.StatusNotFound
		}

		api.HandleError(w, status, err.Error())
		return
	}

	api.HandleResponse(w, http.StatusOK, tx)
}

func (a *API) SendTx(w http.ResponseWriter, r *http.Request) {
	body := &api.TxBody{}

	err := json.NewDecoder(r.Body).Decode(body)
	if err != nil {
		api.HandleError(w, http.StatusBadRequest, "invalid post body")
		return
	}

	txHash, err := a.handler.SendTx(body.RawTx)
	if err != nil {
		api.HandleError(w, http.StatusInternalServerError, err.Error())
		return
	}

	api.HandleResponse(w, http.StatusOK, txHash)
}

func (a *API) EstimateGas(w http.ResponseWriter, r *http.Request) {
	body := &api.TxBody{}

	err := json.NewDecoder(r.Body).Decode(body)
	if err != nil {
		api.HandleError(w, http.StatusBadRequest, "invalid post body")
		return
	}

	estimatedGas, err := a.handler.EstimateGas(body.RawTx)
	if err != nil {
		api.HandleError(w, http.StatusInternalServerError, err.Error())
		return
	}

	api.HandleResponse(w, http.StatusOK, estimatedGas)
}
