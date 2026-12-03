package files

import (
	"errors"
	"strings"
	"testing"

	"tuxee/internal/i18n"
)

func TestWallpaperName(t *testing.T) {
	for name, want := range map[string]bool{
		"photo.png": true, "Sky Line.JPEG": true, "art.svg": true, "a.webp": true,
		"": false, ".hidden.png": false, "../x.png": false, "a/b.png": false, `a\b.png`: false,
		"notes.txt": false, "noext": false, "bad\x01.png": false, "bad\xff.png": false,
	} {
		if got := WallpaperName(name); got != want {
			t.Errorf("WallpaperName(%q) = %v, want %v", name, got, want)
		}
	}
}

func TestWallpaperNameErrorExplainsUnsupportedTypes(t *testing.T) {
	for name, key := range map[string]string{"notes.txt": "backend.files.unsupportedWallpaperType", "../x.png": "backend.files.invalidWallpaperName"} {
		var err *i18n.Error
		if !errors.As(WallpaperNameError(name), &err) || err.Message.Key != key {
			t.Errorf("WallpaperNameError(%q) = %v, want %s", name, err, key)
		}
	}
	if err := WallpaperNameError("notes.txt"); !strings.Contains(err.Error(), WallpaperFormats) {
		t.Errorf("unsupported type error %q does not list the formats", err)
	}
}
