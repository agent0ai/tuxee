package server

import "testing"

func TestValidateWallpaper(t *testing.T) {
	n := func(v int) *int { return &v }
	for _, c := range []struct {
		wallpaper    string
		transparency *int
		ok           bool
	}{
		{"", nil, true}, {"builtin:tide", n(0), true}, {"builtin:prism", n(100), true}, {"file:My photo.png", n(42), true},
		{"builtin:facets", nil, true}, {"builtin:leaves", nil, true}, {"builtin:arcs", nil, true},
		{"builtin:missing", nil, false}, {"tide", nil, false}, {"builtin:orbs", nil, false}, {"file:../x.png", nil, false}, {"file:x.txt", nil, false},
		{"", n(-1), false}, {"", n(101), false},
	} {
		if err := validateWallpaper(c.wallpaper, c.transparency); (err == nil) != c.ok {
			t.Errorf("validateWallpaper(%q, %v) = %v", c.wallpaper, c.transparency, err)
		}
	}
}

func TestMigrateReplacedWallpapers(t *testing.T) {
	for old, replacement := range map[string]string{
		"builtin:hex-halftone": "builtin:arcs",
		"builtin:lines":        "builtin:facets",
		"builtin:marble":       "builtin:leaves",
	} {
		settings := Settings{Theme: "dark", Workspaces: []Workspace{}, Wallpaper: &old}
		if err := migrateSettings(&settings); err != nil {
			t.Fatalf("load %s: %v", old, err)
		}
		if got := *settings.Wallpaper; got != replacement {
			t.Errorf("load %s: got %s, want %s", old, got, replacement)
		}
	}
}
