/* SPDX-License-Identifier: GPL-3.0-or-later */

#if !defined(_M_X64)
#error This Sunbird credential library targets Windows x64.
#endif

typedef unsigned __int64 AbiSize;
typedef void (*Reply)(void *slot, const unsigned char *bytes, AbiSize length);

typedef struct {
    unsigned long length;
    unsigned char *bytes;
} DataBlob;

_Static_assert(sizeof(DataBlob) == 16, "Windows x64 DATA_BLOB layout required");

__declspec(dllimport) int __stdcall CryptProtectData(DataBlob *input, const unsigned short *description,
    DataBlob *entropy, void *reserved, void *prompt, unsigned long flags, DataBlob *output);
__declspec(dllimport) int __stdcall CryptUnprotectData(DataBlob *input, unsigned short **description,
    DataBlob *entropy, void *reserved, void *prompt, unsigned long flags, DataBlob *output);
__declspec(dllimport) void *__stdcall LocalFree(void *memory);

long _InterlockedCompareExchange(volatile long *value, long replacement, long expected);
long _InterlockedExchange(volatile long *value, long replacement);
#pragma intrinsic(_InterlockedCompareExchange, _InterlockedExchange)

enum {
    min_account_bytes = 17,
    max_account_bytes = 20,
    min_mode_bytes = 3,
    max_mode_bytes = sizeof("writeCssOnly") - 1,
    max_binding_bytes = max_account_bytes + 1 + max_mode_bytes,
    key_bytes = 48,
    max_blob_bytes = 1024,
    max_hex_bytes = 2 * max_blob_bytes,
    cryptprotect_ui_forbidden = 0x01
};

static const unsigned char entropy_domain[] = "Midnightcord Sunbird Cloud DPAPI v1:";
static const unsigned char key_prefix[] = "mcc1-";
static const unsigned char hex_digits[] = "0123456789abcdef";

typedef struct {
    unsigned int binding_length;
    const unsigned char *value;
    unsigned int value_length;
} Argument;

/* A callback copies its response synchronously. A reentrant call fails closed. */
static volatile long credential_in_use;
static unsigned char input_bytes[max_blob_bytes];
static unsigned char entropy_bytes[sizeof(entropy_domain) - 1 + max_binding_bytes];
static unsigned char reply_hex[max_hex_bytes];

static void clear_bytes(volatile unsigned char *bytes, AbiSize length)
{
    while (length--) *bytes++ = 0;
}

static void copy_bytes(volatile unsigned char *destination, const unsigned char *source, AbiSize length)
{
    while (length--) *destination++ = *source++;
}

static int matches_mode(const unsigned char *mode, unsigned int length, const char *name, unsigned int name_length)
{
    if (length != name_length) return 0;
    for (unsigned int index = 0; index < length; index++) {
        if (mode[index] != (unsigned char)name[index]) return 0;
    }
    return 1;
}

static int valid_mode(const unsigned char *mode, unsigned int length)
{
    return matches_mode(mode, length, "receive", sizeof("receive") - 1)
        || matches_mode(mode, length, "css", sizeof("css") - 1)
        || matches_mode(mode, length, "cssOnly", sizeof("cssOnly") - 1)
        || matches_mode(mode, length, "write", sizeof("write") - 1)
        || matches_mode(mode, length, "writeCss", sizeof("writeCss") - 1)
        || matches_mode(mode, length, "push", sizeof("push") - 1)
        || matches_mode(mode, length, "pushCss", sizeof("pushCss") - 1)
        || matches_mode(mode, length, "writeCssOnly", sizeof("writeCssOnly") - 1)
        || matches_mode(mode, length, "pushCssOnly", sizeof("pushCssOnly") - 1);
}

static int split_argument(const unsigned char *bytes, AbiSize length, Argument *parts)
{
    if (bytes == 0 || length < min_account_bytes + min_mode_bytes + 3 || length > max_binding_bytes + 1 + max_hex_bytes
        || bytes[0] == '0') return 0;
    AbiSize id = 0;
    unsigned int index = 0;
    for (; index < length && bytes[index] != ':'; index++) {
        if (index == max_account_bytes || bytes[index] < '0' || bytes[index] > '9') return 0;
        const unsigned int digit = bytes[index] - '0';
        if (id > (~(AbiSize)0 - digit) / 10) return 0;
        id = id * 10 + digit;
    }
    if (index < min_account_bytes || index == length) return 0;

    const unsigned int mode_start = ++index;
    for (; index < length && bytes[index] != ':'; index++) {
        if (index - mode_start == max_mode_bytes) return 0;
    }
    if (index + 1 >= length || !valid_mode(bytes + mode_start, index - mode_start)) return 0;
    parts->binding_length = index;
    parts->value = bytes + index + 1;
    parts->value_length = (unsigned int)(length - index - 1);
    return 1;
}

static int base64url_value(unsigned char value)
{
    if (value >= 'A' && value <= 'Z') return value - 'A';
    if (value >= 'a' && value <= 'z') return value - 'a' + 26;
    if (value >= '0' && value <= '9') return value - '0' + 52;
    if (value == '-') return 62;
    if (value == '_') return 63;
    return -1;
}

static int valid_key(const unsigned char *bytes, unsigned long length)
{
    if (bytes == 0 || length != key_bytes) return 0;
    for (AbiSize index = 0; index < sizeof(key_prefix) - 1; index++) {
        if (bytes[index] != key_prefix[index]) return 0;
    }
    for (AbiSize index = sizeof(key_prefix) - 1; index < key_bytes; index++) {
        if (base64url_value(bytes[index]) < 0) return 0;
    }
    return (base64url_value(bytes[key_bytes - 1]) & 3) == 0;
}

static int from_hex(unsigned char digit)
{
    if (digit >= '0' && digit <= '9') return digit - '0';
    if (digit >= 'a' && digit <= 'f') return digit - 'a' + 10;
    return -1;
}

static int decode_blob(const Argument *parts)
{
    for (unsigned int index = 0; index < parts->value_length; index += 2) {
        const int high = from_hex(parts->value[index]);
        const int low = from_hex(parts->value[index + 1]);
        if (high < 0 || low < 0) return 0;
        input_bytes[index / 2] = (unsigned char)((high << 4) | low);
    }
    return 1;
}

static DataBlob credential_entropy(const unsigned char *binding, unsigned int binding_length)
{
    const unsigned long domain_length = (unsigned long)(sizeof(entropy_domain) - 1);
    copy_bytes(entropy_bytes, entropy_domain, domain_length);
    copy_bytes(entropy_bytes + domain_length, binding, binding_length);
    return (DataBlob){ domain_length + binding_length, entropy_bytes };
}

static void finish_operation(DataBlob *output)
{
    if (output->bytes != 0) {
        clear_bytes(output->bytes, output->length);
        LocalFree(output->bytes);
    }
    clear_bytes(input_bytes, sizeof(input_bytes));
    clear_bytes(entropy_bytes, sizeof(entropy_bytes));
    clear_bytes(reply_hex, sizeof(reply_hex));
    _InterlockedExchange(&credential_in_use, 0);
}

__declspec(dllexport) void midnightcord_cloud_supports_quickcss_only(const unsigned char *argument,
    AbiSize argument_length, Reply reply, void *slot)
{
    (void)argument;
    if (reply != 0 && argument_length == 0) reply(slot, (const unsigned char *)"1", 1);
}

__declspec(dllexport) void midnightcord_cloud_supports_quickcss_only_write(const unsigned char *argument,
    AbiSize argument_length, Reply reply, void *slot)
{
    (void)argument;
    if (reply != 0 && argument_length == 0) reply(slot, (const unsigned char *)"1", 1);
}

__declspec(dllexport) void midnightcord_cloud_protect(const unsigned char *argument,
    AbiSize argument_length, Reply reply, void *slot)
{
    Argument parts;
    if (reply == 0 || !split_argument(argument, argument_length, &parts) || !valid_key(parts.value, parts.value_length)
        || _InterlockedCompareExchange(&credential_in_use, 1, 0) != 0) return;

    copy_bytes(input_bytes, parts.value, key_bytes);
    DataBlob input = { key_bytes, input_bytes };
    DataBlob entropy = credential_entropy(argument, parts.binding_length);
    DataBlob output = { 0, 0 };
    if (CryptProtectData(&input, 0, &entropy, 0, 0, cryptprotect_ui_forbidden, &output)
        && output.bytes != 0 && output.length != 0 && output.length <= max_blob_bytes) {
        for (unsigned long index = 0; index < output.length; index++) {
            reply_hex[index * 2] = hex_digits[output.bytes[index] >> 4];
            reply_hex[index * 2 + 1] = hex_digits[output.bytes[index] & 15];
        }
        reply(slot, reply_hex, output.length * 2);
    }
    finish_operation(&output);
}

__declspec(dllexport) void midnightcord_cloud_unprotect(const unsigned char *argument,
    AbiSize argument_length, Reply reply, void *slot)
{
    Argument parts;
    if (reply == 0 || !split_argument(argument, argument_length, &parts)
        || parts.value_length > max_hex_bytes || parts.value_length % 2 != 0
        || _InterlockedCompareExchange(&credential_in_use, 1, 0) != 0) return;

    DataBlob output = { 0, 0 };
    if (decode_blob(&parts)) {
        DataBlob input = { parts.value_length / 2, input_bytes };
        DataBlob entropy = credential_entropy(argument, parts.binding_length);
        if (CryptUnprotectData(&input, 0, &entropy, 0, 0, cryptprotect_ui_forbidden, &output)
            && valid_key(output.bytes, output.length)) {
            reply(slot, output.bytes, key_bytes);
        }
    }
    finish_operation(&output);
}
