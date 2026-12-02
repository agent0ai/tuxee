package server

import "testing"

func TestTailLines(t *testing.T) {
	for _, test := range []struct {
		text  string
		count int
		want  string
	}{
		{"a\nb\nc", 1, "c"},
		{"a\nb\nc", 2, "b\nc"},
		{"a\nb\nc", 3, "a\nb\nc"},
		{"a\nb\nc", 100, "a\nb\nc"},
		{"", 5, ""},
		{"a\n\nc", 2, "\nc"},
	} {
		if got := tailLines(test.text, test.count); got != test.want {
			t.Errorf("tailLines(%q, %d) = %q, want %q", test.text, test.count, got, test.want)
		}
	}
}
