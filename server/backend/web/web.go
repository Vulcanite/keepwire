// Package web holds the built web UI. `make frontend` fills dist.
package web

import "embed"

//go:embed all:dist
var Dist embed.FS
