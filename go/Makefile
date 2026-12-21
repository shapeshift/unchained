MODULES := $(shell find . -name go.mod -not -path './vendor/*' -exec dirname {} \;)
GENERATORS := $(patsubst ./coinstacks/%,generate-%,$(filter ./coinstacks/%,$(MODULES)))
MAKEFLAGS += --no-print-directory
GOPATH=$(firstword $(subst :, ,$(shell go env GOPATH)))

.PHONY: all build clean generate install lint tidy $(GENERATORS)

all: install generate

generate:
	@$(MAKE) -j $(GENERATORS)

$(GENERATORS): generate-%:
	@$(MAKE) -C coinstacks/$* install
	@$(MAKE) -C coinstacks/$* generate

install:
	go install gotest.tools/gotestsum@v1.13.0
	go install golang.org/x/tools/cmd/goimports@v0.53.0
	bash scripts/install-golangci-lint.sh 2.15.0 $(GOPATH)/bin/golangci-lint-2.15.0

define build_mod
build-$(subst /,-,$(1)):
	@if echo $(1) | grep -q 'mayachain'; then \
		cd $(1) && CGO_ENABLED=1 CGO_LDFLAGS="-L$(CURDIR)/lib -lzec" go build ./...; \
	else \
		cd $(1) && go build ./...; \
	fi
endef

$(foreach mod,$(MODULES),$(eval $(call build_mod,$(mod))))
build:
	@$(MAKE) -j $(foreach mod,$(MODULES),build-$(subst /,-,$(mod)))

define lint_mod
lint-$(subst /,-,$(1)):
	@cd $(1) && golangci-lint-2.15.0 run --allow-parallel-runners
endef

$(foreach mod,$(MODULES),$(eval $(call lint_mod,$(mod))))
lint:
	@$(MAKE) -j $(foreach mod,$(MODULES),lint-$(subst /,-,$(mod)))

clean:
	@for mod in $(MODULES); do (cd $$mod && go clean ./...) & done; wait
	find . -type f -name 'swagger.json' -exec rm -f {} +

tidy:
	@for mod in $(MODULES); do (cd $$mod && go mod tidy) & done; wait
