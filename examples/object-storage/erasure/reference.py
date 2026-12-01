"""Reference Reed-Solomon erasure code shared by the Rust, C# and JavaScript clink.

GF(2^8) with the polynomial 0x11d and generator 2. The code is systematic:
shards 0..K-1 are the data, cut into K equal pieces (zero-padded); parity
shard K+i byte b is XOR over j of C[i][j] * data_j[b], with the Cauchy matrix
C[i][j] = 1 / ((K + i) XOR j). Any K of the K+M shards rebuild the data.

Run it to print the shared test vector of docs/OBJECT-STORAGE.md.
"""

import hashlib
import json
import struct

EXP = [0] * 512
LOG = [0] * 256
x = 1
for i in range(255):
    EXP[i] = x
    LOG[x] = i
    x <<= 1
    if x & 0x100:
        x ^= 0x11D
for i in range(255, 512):
    EXP[i] = EXP[i - 255]


def mul(a, b):
    return 0 if a == 0 or b == 0 else EXP[LOG[a] + LOG[b]]


def inv(a):
    return EXP[255 - LOG[a]]


def cauchy(k, m):
    return [[inv((k + i) ^ j) for j in range(k)] for i in range(m)]


def encode(data, k, m):
    size = -(-len(data) // k) if data else 0
    padded = data + bytes(size * k - len(data))
    shards = [padded[j * size : (j + 1) * size] for j in range(k)]
    for row in cauchy(k, m):
        parity = bytearray(size)
        for j, coef in enumerate(row):
            for b in range(size):
                parity[b] ^= mul(coef, shards[j][b])
        shards.append(bytes(parity))
    return shards


def frame(shard, k, m, index, length):
    """The stored shard: 48-byte header, then the bytes."""
    header = b"clec" + bytes([1, k, m, index]) + struct.pack(">Q", length)
    return header + hashlib.sha256(shard).digest() + shard


def solve(rows, k):
    """Inverts the k x k matrix `rows` over GF(2^8) (Gauss-Jordan)."""
    a = [list(r) + [1 if i == j else 0 for j in range(k)] for i, r in enumerate(rows)]
    for col in range(k):
        pivot = next(r for r in range(col, k) if a[r][col])
        a[col], a[pivot] = a[pivot], a[col]
        f = inv(a[col][col])
        a[col] = [mul(f, v) for v in a[col]]
        for r in range(k):
            if r != col and a[r][col]:
                f = a[r][col]
                a[r] = [v ^ mul(f, w) for v, w in zip(a[r], a[col], strict=True)]
    return [row[k:] for row in a]


def decode(available, k, m, length):
    """`available` maps shard index -> bytes; any k of them."""
    matrix = [[1 if i == j else 0 for j in range(k)] for i in range(k)] + cauchy(k, m)
    chosen = sorted(available)[:k]
    inverse = solve([matrix[i] for i in chosen], k)
    size = len(available[chosen[0]])
    data = bytearray()
    for j in range(k):
        piece = bytearray(size)
        for t, i in enumerate(chosen):
            coef = inverse[j][t]
            for b in range(size):
                piece[b] ^= mul(coef, available[i][b])
        data += piece
    return bytes(data[:length])


if __name__ == "__main__":
    data = bytes(range(100)) + b"clink erasure coding"
    k, m = 3, 2
    shards = encode(data, k, m)
    for lost in [(0, 1), (0, 4), (2, 3), (3, 4)]:
        left = {i: s for i, s in enumerate(shards) if i not in lost}
        assert decode(left, k, m, len(data)) == data, lost
    print(
        json.dumps(
            {
                "k": k,
                "m": m,
                "data_hex": data.hex(),
                "sha256": hashlib.sha256(data).hexdigest(),
                "cauchy": cauchy(k, m),
                "shards_hex": [s.hex() for s in shards],
                "frame0_hex": frame(shards[0], k, m, 0, len(data)).hex(),
                "frame4_hex": frame(shards[4], k, m, 4, len(data)).hex(),
            },
            indent=1,
        )
    )
