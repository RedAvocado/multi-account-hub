#include <zlib.h>

// Input includes the RFC 7692 sync-flush trailer. Only bounded, independent
// messages that consume all their input and leave output space qualify.
// An independent sync-flushed message has no final
// block, so zlib returns Z_BUF_ERROR at the end of such a message.
unsigned hub_inflate(unsigned char *input, unsigned length, unsigned char *output, unsigned capacity) {
    z_stream z = {0};
    if (inflateInit2(&z, -MAX_WBITS) != Z_OK) return 0;
    z.next_in = input;
    z.avail_in = length;
    z.next_out = output;
    z.avail_out = capacity;
    int rc = inflate(&z, Z_FINISH);
    unsigned produced = (rc == Z_BUF_ERROR && z.avail_in == 0 && z.avail_out > 0 &&
                         (z.data_type & 63) == 0) ? capacity - z.avail_out : 0;
    // For the full-message observer only, prove that the decoded output
    // exceeded Node's 512 KiB limit. Leave all small-frame results unchanged.
    // In this case the output is a prefix, never a complete message.
    if (capacity == 524289u && z.avail_out == 0 && z.total_out == capacity &&
        (rc == Z_BUF_ERROR || rc == Z_OK || rc == Z_STREAM_END)) {
        produced = capacity;
    }
    if (inflateEnd(&z) != Z_OK) return 0;
    return produced;
}
