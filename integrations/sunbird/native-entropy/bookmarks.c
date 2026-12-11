/* SPDX-License-Identifier: GPL-3.0-or-later */

#if !defined(_M_X64)
#error This Sunbird library targets Windows x64.
#endif

typedef unsigned __int64 AbiSize;
typedef void (*Reply)(void *slot, const unsigned char *bytes, AbiSize length);

__declspec(dllimport) long __stdcall BCryptOpenAlgorithmProvider(void **algorithm,
    const unsigned short *name, const unsigned short *implementation, unsigned long flags);
__declspec(dllimport) long __stdcall BCryptDeriveKeyPBKDF2(void *algorithm,
    unsigned char *password, unsigned long password_length, unsigned char *salt, unsigned long salt_length,
    unsigned __int64 iterations, unsigned char *key, unsigned long key_length, unsigned long flags);
__declspec(dllimport) long __stdcall BCryptCloseAlgorithmProvider(void *algorithm, unsigned long flags);

long _InterlockedCompareExchange(volatile long *value, long replacement, long expected);
long _InterlockedExchange(volatile long *value, long replacement);
#pragma intrinsic(_InterlockedCompareExchange, _InterlockedExchange)

enum {
    bookmark_salt_length = 16,
    message_salt_length = 32,
    key_length = 32,
    max_password_length = 1024,
    bcrypt_hmac = 0x00000008
};

static volatile long derive_in_use;
static unsigned char password_bytes[max_password_length];
static unsigned char salt_bytes[message_salt_length];
static unsigned char key_bytes[key_length];
static unsigned char encoded_key[key_length * 2];

static void clear_bytes(volatile unsigned char *bytes, AbiSize size)
{
    while (size--) *bytes++ = 0;
}

static int digit(unsigned char value)
{
    if (value >= '0' && value <= '9') return value - '0';
    if (value >= 'a' && value <= 'f') return value - 'a' + 10;
    return -1;
}

static int decode_hex(unsigned char *output, const unsigned char *input, unsigned long length)
{
    for (unsigned long index = 0; index < length; index++) {
        const int hi = digit(input[index * 2]);
        const int lo = digit(input[index * 2 + 1]);
        if (hi < 0 || lo < 0) return 0;
        output[index] = (unsigned char)((hi << 4) + lo);
    }
    return 1;
}

static void derive_key(const unsigned char *argument, AbiSize argument_length, unsigned long salt_length,
    unsigned long iterations, Reply reply, void *slot)
{
    const AbiSize salt_wire_length = salt_length * 2 + 1;
    if (!argument || !reply || argument_length <= salt_wire_length
        || argument_length > salt_wire_length + max_password_length * 2
        || (argument_length - salt_wire_length) % 2 || argument[salt_wire_length - 1] != ':'
        || _InterlockedCompareExchange(&derive_in_use, 1, 0) != 0) return;

    const unsigned long password_length = (unsigned long)((argument_length - salt_wire_length) / 2);
    void *algorithm = 0;
    if (decode_hex(salt_bytes, argument, salt_length)
        && decode_hex(password_bytes, argument + salt_wire_length, password_length)
        && BCryptOpenAlgorithmProvider(&algorithm, L"SHA256", 0, bcrypt_hmac) == 0) {
        const long result = BCryptDeriveKeyPBKDF2(algorithm, password_bytes, password_length, salt_bytes,
            salt_length, iterations, key_bytes, key_length, 0);
        BCryptCloseAlgorithmProvider(algorithm, 0);
        if (result == 0) {
            static const unsigned char digits[] = "0123456789abcdef";
            for (unsigned long index = 0; index < key_length; index++) {
                encoded_key[index * 2] = digits[key_bytes[index] >> 4];
                encoded_key[index * 2 + 1] = digits[key_bytes[index] & 15];
            }
            reply(slot, encoded_key, sizeof(encoded_key));
        }
    }
    clear_bytes(encoded_key, sizeof(encoded_key));
    clear_bytes(key_bytes, sizeof(key_bytes));
    clear_bytes(password_bytes, sizeof(password_bytes));
    clear_bytes(salt_bytes, sizeof(salt_bytes));
    _InterlockedExchange(&derive_in_use, 0);
}

__declspec(dllexport) void midnightcord_bookmarks_derive(const unsigned char *argument,
    AbiSize argument_length, Reply reply, void *slot)
{
    derive_key(argument, argument_length, bookmark_salt_length, 600000, reply, slot);
}

/* Six digits, then ':', then the same hex salt/password fields as bookmarks. */
__declspec(dllexport) void midnightcord_encrypted_message_derive(const unsigned char *argument,
    AbiSize argument_length, Reply reply, void *slot)
{
    enum { iteration_digits = 6, iteration_wire_length = iteration_digits + 1 };
    if (!argument || !reply || argument_length <= iteration_wire_length
        || argument[iteration_digits] != ':') return;

    unsigned long iterations = 0;
    for (AbiSize index = 0; index < iteration_digits; index++) {
        const unsigned char value = argument[index];
        if (value < '0' || value > '9') return;
        iterations = iterations * 10 + (unsigned long)(value - '0');
    }
    if (iterations != 100000 && iterations != 200000 && iterations != 310000 && iterations != 600000) return;

    derive_key(argument + iteration_wire_length, argument_length - iteration_wire_length,
        message_salt_length, iterations, reply, slot);
}
