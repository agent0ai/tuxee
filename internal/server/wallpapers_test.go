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
		{"builtin:missing", nil, false}, {"tide", nil, false}, {"builtin:orbs", nil, false}, {"file:../x.png", nil, false}, {"file:x.txt", nil, false},
		{"", n(-1), false}, {"", n(101), false},
	} {
		if err := validateWallpaper(c.wallpaper, c.transparency); (err == nil) != c.ok {
			t.Errorf("validateWallpaper(%q, %v) = %v", c.wallpaper, c.transparency, err)
		}
	}
}
