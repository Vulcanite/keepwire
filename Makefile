.PHONY: build frontend extension test

VERSION ?= $(shell git describe --tags --always --dirty 2>/dev/null || echo dev)

# One binary with the web UI inside: bin/keepwire
build: frontend
	cd server/backend && CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -X main.version=$(VERSION)" -o ../../bin/keepwire .

frontend:
	npm run build -w server/frontend

# client/dist/chrome (Chrome, Brave, Edge) and client/dist/firefox
extension:
	npm run build -w client

test:
	npm test --workspaces --if-present
	npm run typecheck --workspaces --if-present
	cd server/backend && go vet ./... && go test ./...
