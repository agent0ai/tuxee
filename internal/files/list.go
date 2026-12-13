package files

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"tuxee/internal/i18n"
)

const detailBatch = 1000

type listItem struct {
	Name      string `json:"name"`
	Directory bool   `json:"directory,omitempty"`
	Symlink   bool   `json:"symlink,omitempty"`
	*listDetails
	key string
}

type listDetails struct {
	Size     int64 `json:"size"`
	Modified int64 `json:"modified"`
}

func browse(ctx context.Context, r Request, response *Response) error {
	var items []listItem
	switch r.Mode {
	case "batch":
		if len(r.Paths) == 0 || len(r.Paths) > detailBatch {
			return i18n.New("backend.files.invalidWorkerRequest")
		}
		for _, name := range r.Paths {
			if name == "" || name == "." || name == ".." || strings.ContainsAny(name, "/\x00") {
				return i18n.New("backend.files.invalidWorkerRequest")
			}
			items = append(items, listItem{Name: name})
		}
	case "browse", "details":
		directory, err := os.Open(r.Path)
		if err != nil {
			return err
		}
		defer directory.Close()
		const limit = 100000
		entries, err := directory.ReadDir(limit + 1)
		if err != nil && !errors.Is(err, io.EOF) {
			return err
		}
		if len(entries) > limit {
			entries = entries[:limit]
			response.Truncated = true
		}
		items = make([]listItem, len(entries))
		for i, entry := range entries {
			if err := ctx.Err(); err != nil {
				return err
			}
			item := listItem{Name: entry.Name(), Directory: entry.IsDir(), Symlink: entry.Type()&os.ModeSymlink != 0, key: strings.ToLower(entry.Name())}
			if item.Symlink {
				target, err := os.Stat(filepath.Join(r.Path, item.Name))
				item.Directory = err == nil && target.IsDir()
			}
			items[i] = item
		}
		sort.Slice(items, func(i, j int) bool {
			a, b := items[i], items[j]
			if a.Directory != b.Directory {
				return a.Directory
			}
			if a.key == b.key {
				return a.Name < b.Name
			}
			return a.key < b.key
		})
	default:
		return i18n.New("backend.files.invalidWorkerRequest")
	}
	for i := range items {
		if r.Mode == "browse" && i >= detailBatch {
			break
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if info, err := os.Lstat(filepath.Join(r.Path, items[i].Name)); err == nil {
			items[i].listDetails = &listDetails{info.Size(), info.ModTime().UnixMilli()}
		}
	}
	// The server forwards the compact array without decoding each row again.
	var err error
	response.Listing, err = json.Marshal(items)
	return err
}
