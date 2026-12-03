package files

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"unicode"
	"unicode/utf8"

	"tuxee/internal/i18n"
)

const (
	// WallpaperDirectory names the account's uploaded wallpaper folder inside its Tuxee state directory.
	WallpaperDirectory = "wallpapers"
	// MaxWallpapers bounds the listed images; further files stay on disk but are not offered.
	MaxWallpapers = 200
	// MaxWallpaperBytes bounds one uploaded image.
	MaxWallpaperBytes = 64 << 20
)

// WallpaperTypes maps the accepted image extensions to their served media types.
var WallpaperTypes = map[string]string{
	".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
	".gif": "image/gif", ".avif": "image/avif", ".bmp": "image/bmp", ".svg": "image/svg+xml",
}

// WallpaperFormats names the accepted image formats for people choosing a file.
const WallpaperFormats = "PNG, JPEG, WebP, GIF, AVIF, BMP, SVG"

// WallpaperName reports whether name is a plain, visible image file name inside the wallpaper folder.
func WallpaperName(name string) bool { return WallpaperNameError(name) == nil }

// WallpaperNameError explains why name cannot be a wallpaper: not a plain visible name, or not a supported image type.
func WallpaperNameError(name string) error {
	invalid := name == "" || len(name) > 255 || !utf8.ValidString(name) || strings.HasPrefix(name, ".") || strings.ContainsAny(name, "/\\")
	for _, r := range name {
		invalid = invalid || unicode.IsControl(r)
	}
	if invalid {
		return i18n.New("backend.files.invalidWallpaperName")
	}
	if WallpaperTypes[strings.ToLower(filepath.Ext(name))] == "" {
		return i18n.New("backend.files.unsupportedWallpaperType", i18n.Vars{"formats": WallpaperFormats})
	}
	return nil
}

// wallpaperOperation resolves the account's wallpaper folder inside the
// credential-dropped worker, creating it privately, and lists, reads or stores images there.
func wallpaperOperation(ctx context.Context, r Request, body io.Reader) (Response, *os.File, error) {
	folder, err := stateDirectory(WallpaperDirectory)
	if err != nil {
		return Response{}, nil, err
	}
	if err = os.MkdirAll(folder, 0700); err != nil {
		return Response{}, nil, err
	}
	switch r.Operation {
	case "wallpaper-list":
		response := Response{Path: folder, Entries: []Entry{}}
		directory, err := os.Open(folder)
		if err != nil {
			return response, nil, err
		}
		defer directory.Close()
		entries, err := directory.ReadDir(4096)
		if err != nil && !errors.Is(err, io.EOF) {
			return response, nil, err
		}
		for _, entry := range entries {
			if !WallpaperName(entry.Name()) {
				continue
			}
			// Follow links so a linked image appears with its real size and type.
			path := filepath.Join(folder, entry.Name())
			info, err := os.Stat(path)
			if err != nil || !info.Mode().IsRegular() {
				continue
			}
			response.Entries = append(response.Entries, metadata(path, info))
		}
		sort.Slice(response.Entries, func(i, j int) bool {
			a, b := response.Entries[i], response.Entries[j]
			if !a.Modified.Equal(b.Modified) {
				return a.Modified.Before(b.Modified)
			}
			return a.Name < b.Name
		})
		if len(response.Entries) > MaxWallpapers {
			response.Entries = response.Entries[len(response.Entries)-MaxWallpapers:]
			response.Truncated = true
		}
		return response, nil, nil
	case "wallpaper-read", "wallpaper-upload":
		if err := WallpaperNameError(r.Name); err != nil {
			return Response{}, nil, err
		}
		r.Path = filepath.Join(folder, r.Name)
		if r.Operation == "wallpaper-read" {
			r.Operation = "download"
			return execute(ctx, r, nil)
		}
		if r.Size > MaxWallpaperBytes {
			return Response{}, nil, i18n.New("backend.files.wallpaperTooLarge", i18n.Vars{"maxMiB": MaxWallpaperBytes >> 20})
		}
		path, err := upload(ctx, r.Path, body, r.Size, true)
		return Response{Path: path}, nil, err
	}
	return Response{}, nil, i18n.New("backend.files.unknownFileOperation")
}
