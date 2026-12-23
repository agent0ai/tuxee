// Standalone libvterm probe. Input is synthetic, never from a live session.
#define _POSIX_C_SOURCE 200809L
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <vterm.h>

enum { cols = 80, rows = 24, history = 5000 };
static size_t allocated, calls, pushed;
static VTermScreenCell (*lines)[cols];
static void *allocate(size_t n, void *unused) {
    calls++;
    allocated += n;
    void *p = calloc(1, n);
    assert(p);
    return p;
}
static void release(void *p, void *unused) { free(p); }
static int push(int width, const VTermScreenCell *cells, void *unused) {
    assert(width == cols);
    memcpy(lines[pushed++ % history], cells, sizeof(*lines));
    return 1;
}
static long long now(void) {
    struct timespec tv;
    assert(clock_gettime(CLOCK_MONOTONIC, &tv) == 0);
    return tv.tv_sec * 1000000000LL + tv.tv_nsec;
}
int main(int argc, char **argv) {
    assert(argc == 3);
    int repeat = atoi(argv[1]), chunk = atoi(argv[2]);
    assert(repeat > 0 && chunk > 0);
    static char input[1<<20];
    size_t n = fread(input, 1, sizeof(input), stdin);
    assert(n && feof(stdin));
    VTermAllocatorFunctions allocator = {allocate, release};
    VTermScreenCallbacks callbacks = {.sb_pushline = push};
    VTerm *vt = vterm_build(&(struct VTermBuilder){.rows=rows,.cols=cols,.allocator=&allocator});
    vterm_set_utf8(vt, 1);
    VTermScreen *screen = vterm_obtain_screen(vt);
    vterm_screen_enable_altscreen(screen, 1);
    vterm_screen_enable_reflow(screen, true);
    vterm_screen_set_callbacks(screen, &callbacks, NULL);
    vterm_screen_reset(screen, 1);
    size_t initial = allocated, initial_calls = calls;
    lines = calloc(history, sizeof(*lines));
    assert(lines);
    long long start = now();
    for (int i = 0; i < repeat; i++) {
        for (size_t j = 0; j < n; j += chunk) {
            size_t len = n-j < chunk ? n-j : chunk;
            assert(vterm_input_write(vt, input+j, len) == len);
            vterm_screen_flush_damage(screen);
        }
    }
    long long elapsed = now() - start;
    VTermPos pos;
    vterm_state_get_cursorpos(vterm_obtain_state(vt), &pos);
    char reply[4096];
    size_t size = vterm_output_read(vt, reply, sizeof(reply));
    printf("{\"ns\":%lld,\"initial\":%zu,\"extra\":%zu,\"calls\":%zu,\"pushed\":%zu,\"ring\":%zu,\"x\":%d,\"y\":%d,\"reply\":\"",
        elapsed/repeat, initial, allocated-initial, calls-initial_calls, pushed,
        history*sizeof(*lines), pos.col, pos.row);
    for (size_t i = 0; i < size; i++) printf("%02x", (unsigned char)reply[i]);
    printf("\",\"first\":[");
    VTermScreenCell cell = {0};
    assert(vterm_screen_get_cell(screen, (VTermPos){0,0}, &cell));
    for (int i=0; i<VTERM_MAX_CHARS_PER_CELL && cell.chars[i]; i++)
        printf("%s%u", i ? "," : "", cell.chars[i]);
    puts("]}");
    vterm_free(vt);
    free(lines);
}
