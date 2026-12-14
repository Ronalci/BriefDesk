/*
 * BriefDesk WeCom MsgAudit Native Bridge Template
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
 */

#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "WeWorkFinanceSdk_C.h"

#define MAX_KEY_LINE_BYTES 4096u
#define MAX_MESSAGE_LINE_BYTES (2u * 1024u * 1024u)
#define MAX_STDOUT_BYTES (8u * 1024u * 1024u)

static void emit_error_json(int errcode, const char *errmsg) {
  fprintf(stdout, "{\"errcode\":%d,\"errmsg\":\"%s\"}\n", errcode, errmsg ? errmsg : "sdk error");
  fflush(stdout);
}

static char *read_line_bounded(FILE *fp, size_t limit) {
  size_t cap = 4096;
  size_t len = 0;
  char *buf = (char *)malloc(cap);
  if (!buf) return NULL;

  int ch;
  while ((ch = fgetc(fp)) != EOF) {
    if (ch == '\n') break;
    if (len == limit || ch == '\0') {
      free(buf);
      return NULL;
    }
    if (len + 1 >= cap) {
      size_t next_cap = cap * 2;
      if (next_cap > limit + 1) next_cap = limit + 1;
      char *grown = (char *)realloc(buf, next_cap);
      if (!grown) {
        free(buf);
        return NULL;
      }
      buf = grown;
      cap = next_cap;
    }
    buf[len++] = (char)ch;
  }

  if (len == 0 || ferror(fp)) {
    free(buf);
    return NULL;
  }

  /* Strip optional trailing CR */
  if (len > 0 && buf[len - 1] == '\r') {
    len--;
  }
  buf[len] = '\0';
  return buf;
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

static int cmd_decrypt(void) {
  char *encrypt_key = read_line_bounded(stdin, MAX_KEY_LINE_BYTES);
  char *encrypt_msg = encrypt_key ? read_line_bounded(stdin, MAX_MESSAGE_LINE_BYTES) : NULL;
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

  errno = 0;
  char *end_seq = NULL;
  unsigned long long seq = strtoull(argv[2], &end_seq, 10);
  if (errno != 0 || !end_seq || *end_seq != '\0') {
    emit_error_json(10000, "invalid seq argument");
    return 1;
  }

  errno = 0;
  char *end_limit = NULL;
  unsigned long limit_ul = strtoul(argv[3], &end_limit, 10);
  if (errno != 0 || !end_limit || *end_limit != '\0' || limit_ul == 0 || limit_ul > 1000) {
    emit_error_json(10000, "invalid limit argument (must be 1..1000)");
    return 1;
  }

  int timeout_sec = 10;
  if (argc >= 5) {
    int parsed = atoi(argv[4]);
    if (parsed > 0 && parsed <= 120) {
      timeout_sec = parsed;
    }
  }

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

int main(int argc, char **argv) {
  if (argc < 2) {
    emit_error_json(10000, "usage: wecom_bridge <getchatdata|decrypt|health> ...");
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
  emit_error_json(10000, "unknown subcommand");
  return 1;
}
