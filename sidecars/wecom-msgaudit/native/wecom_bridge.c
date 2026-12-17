/*
 * BriefDesk WeCom MsgAudit Native Bridge
 *
 * Links against Tencent's official Linux x86-64 C SDK:
 *   - WeWorkFinanceSdk_C.h
 *   - libWeWorkFinanceSdk_C.so
 *
 * Security design:
 *   - Credentials (WECOM_CORP_ID, WECOM_ARCHIVE_SECRET, optional WECOM_PROXY,
 *     WECOM_PROXY_PASSWD) are passed via environment variables, never CLI args.
 *   - RSA-PKCS1 private key unwrapping stays in Node.js (src/decrypt.mjs);
 *     this bridge only receives already-unwrapped per-message encrypt_key via stdin.
 *
 * Subcommands:
 *   wecom_bridge getchatdata <seq> <limit> [timeout_sec]
 *   wecom_bridge decrypt        (reads "<encrypt_key>\n<encrypt_chat_msg>\n" from stdin)
 *   wecom_bridge health         (verifies NewSdk() + Init())
 *   wecom_bridge worker         (persistent framed stdio worker: GETCHATDATA / DECRYPT / PING / QUIT)
 */

#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "WeWorkFinanceSdk_C.h"

#define MAX_KEY_LINE_BYTES 4096u
#define MAX_MESSAGE_LINE_BYTES (2u * 1024u * 1024u)
#define MAX_STDOUT_BYTES (8u * 1024u * 1024u)
#define MAX_CMD_LINE_BYTES 256u
#define READ_BUF_SIZE 16384u

typedef struct {
  int fd;
  unsigned char buf[READ_BUF_SIZE];
  size_t pos;
  size_t len;
} BufferedReader;

static void reader_init(BufferedReader *r, int fd) {
  r->fd = fd;
  r->pos = 0;
  r->len = 0;
}

static void write_json_escaped(FILE *out, const char *s) {
  const unsigned char *p = (const unsigned char *)(s ? s : "sdk error");
  fputc('"', out);
  for (; *p != '\0'; p++) {
    unsigned char ch = *p;
    if (ch == '"') {
      fputs("\\\"", out);
    } else if (ch == '\\') {
      fputs("\\\\", out);
    } else if (ch == '\n') {
      fputs("\\n", out);
    } else if (ch == '\r') {
      fputs("\\r", out);
    } else if (ch == '\t') {
      fputs("\\t", out);
    } else if (ch < 0x20u) {
      fprintf(out, "\\u%04x", (unsigned int)ch);
    } else {
      fputc((int)ch, out);
    }
  }
  fputc('"', out);
}

static void emit_error_json(int errcode, const char *errmsg) {
  fprintf(stdout, "{\"errcode\":%d,\"errmsg\":", errcode);
  write_json_escaped(stdout, errmsg);
  fputs("}\n", stdout);
  fflush(stdout);
}

static void emit_worker_error(int errcode, const char *errmsg) {
  fputs("ERR\n", stdout);
  emit_error_json(errcode, errmsg);
}

/*
 * Buffered chunked line reader using fread + memchr.
 * Rejects lines exceeding `limit` bytes or containing embedded NUL bytes.
 * Sets *out_eof = 1 when EOF is reached cleanly at the start of a line.
 */
static char *read_line_bounded(BufferedReader *r, size_t limit, int *out_eof) {
  if (out_eof) *out_eof = 0;
  size_t cap = limit < 4096u ? (limit + 1u) : 4096u;
  size_t len = 0;
  char *out = (char *)malloc(cap);
  if (!out) return NULL;

  int saw_any = 0;
  for (;;) {
    if (r->pos == r->len) {
      ssize_t n;
      do {
        n = read(r->fd, r->buf, READ_BUF_SIZE);
      } while (n < 0 && errno == EINTR);
      r->pos = 0;
      if (n < 0) {
        r->len = 0;
        free(out);
        return NULL;
      }
      r->len = (size_t)n;
      if (n == 0) {
        if (!saw_any) {
          if (out_eof) *out_eof = 1;
          free(out);
          return NULL;
        }
        break;
      }
    }

    saw_any = 1;
    const unsigned char *chunk = r->buf + r->pos;
    size_t avail = r->len - r->pos;
    const unsigned char *nl = (const unsigned char *)memchr(chunk, '\n', avail);
    size_t segment_len = nl ? (size_t)(nl - chunk) : avail;

    /* Reject embedded NUL bytes anywhere in this line segment */
    if (segment_len > 0 && memchr(chunk, '\0', segment_len) != NULL) {
      free(out);
      return NULL;
    }

    if (segment_len > limit - len) {
      free(out);
      return NULL;
    }

    if (len + segment_len + 1u > cap) {
      size_t next_cap = cap;
      while (next_cap < len + segment_len + 1u) {
        if (next_cap > (limit + 1u) / 2u) {
          next_cap = limit + 1u;
          break;
        }
        next_cap *= 2u;
      }
      char *grown = (char *)realloc(out, next_cap);
      if (!grown) {
        free(out);
        return NULL;
      }
      out = grown;
      cap = next_cap;
    }

    if (segment_len > 0) {
      memcpy(out + len, chunk, segment_len);
      len += segment_len;
    }

    r->pos += segment_len + (nl ? 1u : 0u);
    if (nl) break;
  }

  /* Strip optional trailing CR */
  if (len > 0 && out[len - 1] == '\r') {
    len--;
  }
  if (len == 0) {
    free(out);
    return NULL;
  }
  out[len] = '\0';
  return out;
}

static int parse_u64_strict(const char *str, unsigned long long *out) {
  if (!str || !*str || str[0] == '-') return 0;
  errno = 0;
  char *end = NULL;
  unsigned long long val = strtoull(str, &end, 10);
  if (errno != 0 || !end || *end != '\0') return 0;
  *out = val;
  return 1;
}

static int parse_timeout_sec(const char *str, int fallback) {
  if (!str || !*str) return fallback;
  errno = 0;
  char *end = NULL;
  long parsed = strtol(str, &end, 10);
  if (errno != 0 || !end || *end != '\0') return fallback;
  if (parsed > 0 && parsed <= 120) return (int)parsed;
  return fallback;
}

static int emit_slice(Slice_t *slice) {
  const char *content = GetContentFromSlice(slice);
  int length = GetSliceLen(slice);
  if (!content || length <= 0) {
    emit_error_json(10002, "SDK returned an empty slice");
    return 1;
  }
  /* Count the trailing newline in the same limit enforced by the JS adapter. */
  if ((size_t)length >= MAX_STDOUT_BYTES) {
    emit_error_json(10002, "SDK output exceeds bridge limit");
    return 1;
  }
  if (fwrite(content, 1, (size_t)length, stdout) != (size_t)length ||
      fputc('\n', stdout) == EOF || fflush(stdout) == EOF) {
    return 1;
  }
  return 0;
}

static int emit_worker_slice(Slice_t *slice) {
  const char *content = GetContentFromSlice(slice);
  int length = GetSliceLen(slice);
  if (!content || length <= 0) {
    emit_worker_error(10002, "SDK returned an empty slice");
    return 0;
  }
  if ((size_t)length >= MAX_STDOUT_BYTES) {
    emit_worker_error(10002, "SDK output exceeds bridge limit");
    return 0;
  }
  if (fprintf(stdout, "OK %d\n", length) < 0 ||
      fwrite(content, 1, (size_t)length, stdout) != (size_t)length ||
      fputc('\n', stdout) == EOF || fflush(stdout) == EOF) {
    return 1;
  }
  return 0;
}

static int cmd_decrypt(void) {
  BufferedReader reader;
  reader_init(&reader, STDIN_FILENO);
  char *encrypt_key = read_line_bounded(&reader, MAX_KEY_LINE_BYTES, NULL);
  char *encrypt_msg = encrypt_key ? read_line_bounded(&reader, MAX_MESSAGE_LINE_BYTES, NULL) : NULL;
  if (!encrypt_key || !encrypt_msg) {
    free(encrypt_key);
    free(encrypt_msg);
    emit_error_json(10000, "invalid or oversized decrypt input lines");
    return 1;
  }

  Slice_t *msg = NewSlice();
  if (!msg) {
    free(encrypt_key);
    free(encrypt_msg);
    emit_error_json(10003, "NewSlice allocation failed");
    return 1;
  }

  int ret = DecryptData(encrypt_key, encrypt_msg, msg);
  free(encrypt_key);
  free(encrypt_msg);

  if (ret != 0) {
    FreeSlice(msg);
    emit_error_json(ret, "WeWorkFinanceSdk DecryptData failed");
    return 1;
  }

  int result = emit_slice(msg);
  FreeSlice(msg);
  return result;
}

static int cmd_getchatdata(int argc, char **argv) {
  if (argc < 4) {
    emit_error_json(10000, "usage: wecom_bridge getchatdata <seq> <limit> [timeout_sec]");
    return 1;
  }

  const char *corp_id = getenv("WECOM_CORP_ID");
  const char *secret = getenv("WECOM_ARCHIVE_SECRET");
  const char *proxy = getenv("WECOM_PROXY");
  const char *passwd = getenv("WECOM_PROXY_PASSWD");

  if (!corp_id || !*corp_id || !secret || !*secret) {
    emit_error_json(40001, "missing WECOM_CORP_ID or WECOM_ARCHIVE_SECRET env");
    return 1;
  }

  unsigned long long seq = 0;
  if (!parse_u64_strict(argv[2], &seq)) {
    emit_error_json(10000, "invalid seq argument");
    return 1;
  }

  unsigned long long limit_ul = 0;
  if (!parse_u64_strict(argv[3], &limit_ul) || limit_ul == 0 || limit_ul > 1000) {
    emit_error_json(10000, "invalid limit argument (must be 1..1000)");
    return 1;
  }

  int timeout_sec = argc >= 5 ? parse_timeout_sec(argv[4], 10) : 10;

  WeWorkFinanceSdk_t *sdk = NewSdk();
  if (!sdk) {
    emit_error_json(10003, "NewSdk failed");
    return 1;
  }

  int ret = Init(sdk, corp_id, secret);
  if (ret != 0) {
    DestroySdk(sdk);
    emit_error_json(ret, "WeWorkFinanceSdk Init failed");
    return 1;
  }

  Slice_t *chat_datas = NewSlice();
  if (!chat_datas) {
    DestroySdk(sdk);
    emit_error_json(10003, "NewSlice allocation failed");
    return 1;
  }

  ret = GetChatData(
      sdk,
      seq,
      (unsigned int)limit_ul,
      (proxy && *proxy) ? proxy : "",
      (passwd && *passwd) ? passwd : "",
      timeout_sec,
      chat_datas);

  if (ret != 0) {
    FreeSlice(chat_datas);
    DestroySdk(sdk);
    emit_error_json(ret, "WeWorkFinanceSdk GetChatData failed");
    return 1;
  }

  int result = emit_slice(chat_datas);
  FreeSlice(chat_datas);
  DestroySdk(sdk);
  return result;
}

static int cmd_health(void) {
  const char *corp_id = getenv("WECOM_CORP_ID");
  const char *secret = getenv("WECOM_ARCHIVE_SECRET");
  if (!corp_id || !*corp_id || !secret || !*secret) {
    emit_error_json(40001, "missing WECOM_CORP_ID or WECOM_ARCHIVE_SECRET env");
    return 1;
  }

  WeWorkFinanceSdk_t *sdk = NewSdk();
  if (!sdk) {
    emit_error_json(10003, "NewSdk failed");
    return 1;
  }

  int ret = Init(sdk, corp_id, secret);
  DestroySdk(sdk);
  if (ret != 0) {
    emit_error_json(ret, "WeWorkFinanceSdk Init failed");
    return 1;
  }

  fprintf(stdout, "{\"ok\":true}\n");
  fflush(stdout);
  return 0;
}

/*
 * Persistent stdio worker protocol:
 *   Input:
 *     GETCHATDATA <seq> <limit> [timeout_sec]\n
 *     DECRYPT\n<encrypt_key>\n<encrypt_chat_msg>\n
 *     PING\n
 *     QUIT\n
 *   Output per command:
 *     OK <byte_len>\n<exact byte_len bytes>\n
 *     ERR\n{"errcode":...,"errmsg":"..."}\n
 */
static int cmd_worker(void) {
  const char *corp_id = getenv("WECOM_CORP_ID");
  const char *secret = getenv("WECOM_ARCHIVE_SECRET");
  const char *proxy = getenv("WECOM_PROXY");
  const char *passwd = getenv("WECOM_PROXY_PASSWD");

  WeWorkFinanceSdk_t *sdk = NULL;
  BufferedReader reader;
  reader_init(&reader, STDIN_FILENO);
  int exit_code = 0;

  for (;;) {
    int is_eof = 0;
    char *line = read_line_bounded(&reader, MAX_CMD_LINE_BYTES, &is_eof);
    if (!line) {
      if (!is_eof) {
        emit_worker_error(10000, "invalid or oversized worker command");
        exit_code = 1;
      }
      break;
    }

    if (strcmp(line, "QUIT") == 0) {
      free(line);
      break;
    }

    if (strcmp(line, "PING") == 0) {
      free(line);
      if (fputs("OK 11\n{\"ok\":true}\n", stdout) == EOF || fflush(stdout) == EOF) {
        exit_code = 1;
        break;
      }
      continue;
    }

    if (strcmp(line, "DECRYPT") == 0) {
      free(line);
      char *encrypt_key = read_line_bounded(&reader, MAX_KEY_LINE_BYTES, NULL);
      char *encrypt_msg = encrypt_key ? read_line_bounded(&reader, MAX_MESSAGE_LINE_BYTES, NULL) : NULL;
      if (!encrypt_key || !encrypt_msg) {
        free(encrypt_key);
        free(encrypt_msg);
        emit_worker_error(10000, "invalid or oversized decrypt input lines");
        exit_code = 1;
        break;
      }

      Slice_t *msg = NewSlice();
      if (!msg) {
        free(encrypt_key);
        free(encrypt_msg);
        emit_worker_error(10003, "NewSlice allocation failed");
        continue;
      }

      int ret = DecryptData(encrypt_key, encrypt_msg, msg);
      free(encrypt_key);
      free(encrypt_msg);

      if (ret != 0) {
        FreeSlice(msg);
        emit_worker_error(ret, "WeWorkFinanceSdk DecryptData failed");
        continue;
      }

      int io_err = emit_worker_slice(msg);
      FreeSlice(msg);
      if (io_err != 0) {
        exit_code = 1;
        break;
      }
      continue;
    }

    if (strncmp(line, "GETCHATDATA ", 12) == 0) {
      char *args = line + 12;
      char *tok_seq = strtok(args, " ");
      char *tok_limit = strtok(NULL, " ");
      char *tok_timeout = strtok(NULL, " ");
      unsigned long long seq = 0;
      unsigned long long limit_ul = 0;
      if (!tok_seq || !tok_limit || !parse_u64_strict(tok_seq, &seq) ||
          !parse_u64_strict(tok_limit, &limit_ul) || limit_ul == 0 || limit_ul > 1000) {
        free(line);
        emit_worker_error(10000, "invalid GETCHATDATA arguments");
        continue;
      }
      int timeout_sec = parse_timeout_sec(tok_timeout, 10);
      free(line);

      if (!sdk) {
        if (!corp_id || !*corp_id || !secret || !*secret) {
          emit_worker_error(40001, "missing WECOM_CORP_ID or WECOM_ARCHIVE_SECRET env");
          continue;
        }
        sdk = NewSdk();
        if (!sdk) {
          emit_worker_error(10003, "NewSdk failed");
          continue;
        }
        int init_ret = Init(sdk, corp_id, secret);
        if (init_ret != 0) {
          DestroySdk(sdk);
          sdk = NULL;
          emit_worker_error(init_ret, "WeWorkFinanceSdk Init failed");
          continue;
        }
      }

      Slice_t *chat_datas = NewSlice();
      if (!chat_datas) {
        emit_worker_error(10003, "NewSlice allocation failed");
        continue;
      }

      int ret = GetChatData(
          sdk,
          seq,
          (unsigned int)limit_ul,
          (proxy && *proxy) ? proxy : "",
          (passwd && *passwd) ? passwd : "",
          timeout_sec,
          chat_datas);
      if (ret != 0) {
        FreeSlice(chat_datas);
        emit_worker_error(ret, "WeWorkFinanceSdk GetChatData failed");
        continue;
      }

      int io_err = emit_worker_slice(chat_datas);
      FreeSlice(chat_datas);
      if (io_err != 0) {
        exit_code = 1;
        break;
      }
      continue;
    }

    free(line);
    emit_worker_error(10000, "unknown worker command");
  }

  if (sdk) {
    DestroySdk(sdk);
  }
  return exit_code;
}

int main(int argc, char **argv) {
  if (argc < 2) {
    emit_error_json(10000, "usage: wecom_bridge <getchatdata|decrypt|health|worker> ...");
    return 1;
  }
  if (strcmp(argv[1], "getchatdata") == 0) {
    return cmd_getchatdata(argc, argv);
  }
  if (strcmp(argv[1], "decrypt") == 0) {
    return cmd_decrypt();
  }
  if (strcmp(argv[1], "health") == 0) {
    return cmd_health();
  }
  if (strcmp(argv[1], "worker") == 0) {
    return cmd_worker();
  }
  emit_error_json(10000, "unknown subcommand");
  return 1;
}
