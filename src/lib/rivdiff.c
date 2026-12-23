// Rebuild with bash scripts/build-diff-wasm.sh. All lengths are in words.
// Match sequenceDiff.ts traversal and ties exactly. Return -1 on rejected
// dimensions, 0 on exhaustion or 1 with [x, y, length] in buf[0..2].
int snake(const unsigned *a, int n, const unsigned *b, int m, int limit,
          int *buf, int size) {
    if ((unsigned)n > 1000000 || (unsigned)m > 1000000 ||
        (unsigned)limit > 1000000 || size < 4 * limit + 6) return -1;
    const int delta = n - m, odd = delta % 2 != 0, stride = 2 * limit + 3;
    int *f = buf + limit + 1, *r = f + stride;
    // The first step reads only diagonal 1. Later steps only read the
    // previous frontier, so reused scratch space needs no other clearing.
    f[1] = r[1] = 0;
    for (int d = 0; d <= limit; d++) {
        for (int rev = 0; rev < 2; rev++) {
            int *cur = rev ? r : f, *alt = rev ? f : r;
            const int bound = rev ? d : d - 1;
            for (int k = -d; k <= d; k += 2) {
                int x = (k == -d || (k != d && cur[k-1] < cur[k+1]))
                      ? cur[k+1] : cur[k-1] + 1;
                int y = x - k, start = x;
                while (x < n && y < m &&
                       a[rev ? n-1-x : x] == b[rev ? m-1-y : y]) {
                    x++; y++;
                }
                cur[k] = x;
                int other = delta - k;
                if (rev != odd && other >= -bound && other <= bound &&
                    x + alt[other] >= n) {
                    buf[0] = rev ? n-x : start;
                    buf[1] = rev ? m-y : start-k;
                    buf[2] = x-start;
                    return 1;
                }
            }
        }
    }
    return 0;
}

// Hirschberg needs the final LCS row in each direction.
int scores(const unsigned *a, unsigned n, const unsigned *b, unsigned m,
           int rev, unsigned *row, unsigned size) {
    if (n > 1000000 || m > 1000000 || size != m+1) return -1;
    for (unsigned j = 0; j <= m; j++) row[j] = 0;
    for (unsigned i = 0; i < n; i++) {
        unsigned v = a[rev ? n-1-i : i], prev = 0, left = 0;
        for (unsigned j = 0; j < m; j++) {
            unsigned old = row[j+1];
            left = v == b[rev ? m-1-j : j] ? prev+1 : (left > old ? left : old);
            row[j+1] = left;
            prev = old;
        }
    }
    return 0;
}
