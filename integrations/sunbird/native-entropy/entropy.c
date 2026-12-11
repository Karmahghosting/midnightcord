/* SPDX-License-Identifier: GPL-3.0-or-later */

#if !defined(_M_X64)
#error This Sunbird entropy library targets Windows x64.
#endif

/* Windows x64 ABI types. This library has no C runtime dependencies. */
typedef unsigned __int64 AbiSize;
typedef void (*Reply)(void *slot, const unsigned char *bytes, AbiSize length);

typedef struct {
    unsigned int version;
} SunbirdApiHeader;

__declspec(dllimport) long __stdcall BCryptGenRandom(void *algorithm,
    unsigned char *buffer, unsigned long size, unsigned long flags);

long _InterlockedCompareExchange(volatile long *value, long replacement, long expected);
long _InterlockedExchange(volatile long *value, long replacement);
#pragma intrinsic(_InterlockedCompareExchange, _InterlockedExchange)

typedef struct {
    unsigned long first;
    unsigned long second;
    unsigned long third;
} Nonce;

typedef struct {
    unsigned __int64 first;
    unsigned __int64 second;
    unsigned __int64 third;
} HexNonce;

_Static_assert(sizeof(Nonce) == 12, "AES-GCM nonce must be 96 bits");
_Static_assert(sizeof(HexNonce) == 24, "Nonce must contain 24 hex characters");

/* Sunbird copies the response before the callback returns. The nonces are public. */
static volatile long nonce_in_use;
static Nonce nonce;
static HexNonce hex_nonce;

static void clear_key_bytes(volatile unsigned char *bytes, AbiSize length)
{
    for (AbiSize index = 0; index < length; index++) bytes[index] = 0;
}

__declspec(dllexport) int sunbird_native_init(const SunbirdApiHeader *api)
{
    return api != 0 && api->version == 1 ? 0 : 1;
}

__declspec(dllexport) void midnightcord_cloud_nonce(const unsigned char *argument,
    AbiSize argument_length, Reply reply, void *slot)
{
    (void)argument;
    if (argument_length != 0 || reply == 0 || _InterlockedCompareExchange(&nonce_in_use, 1, 0) != 0) return;

    unsigned char *bytes = (unsigned char *)&nonce;
    const unsigned long bcrypt_use_system_preferred_rng = 0x00000002;
    if (BCryptGenRandom(0, bytes, sizeof(nonce), bcrypt_use_system_preferred_rng) == 0) {
        static const unsigned char digits[] = "0123456789abcdef";
        unsigned char *encoded = (unsigned char *)&hex_nonce;
        for (AbiSize index = 0; index < sizeof(nonce); index++) {
            encoded[index * 2] = digits[bytes[index] >> 4];
            encoded[index * 2 + 1] = digits[bytes[index] & 15];
        }
        reply(slot, encoded, sizeof(hex_nonce));
    }
    _InterlockedExchange(&nonce_in_use, 0);
}

/* This no-entry DLL has no CRT security cookie. This export copies no caller
 * data and only writes the fixed-size key and its fixed-size encoding. */
__declspec(dllexport) __declspec(safebuffers) void midnightcord_cloud_key(const unsigned char *argument,
    AbiSize argument_length, Reply reply, void *slot)
{
    (void)argument;
    if (argument_length != 0 || reply == 0) return;

    static const unsigned char alphabet[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    static const unsigned char prefix[] = "mcc1-";
    unsigned char key[32];
    unsigned char encoded[sizeof(prefix) - 1 + 43];
    const unsigned long bcrypt_use_system_preferred_rng = 0x00000002;
    if (BCryptGenRandom(0, key, sizeof(key), bcrypt_use_system_preferred_rng) == 0) {
        AbiSize output = sizeof(prefix) - 1;
        for (AbiSize index = 0; index < output; index++) encoded[index] = prefix[index];

        AbiSize index = 0;
        for (; index + 2 < sizeof(key); index += 3) {
            unsigned int bits = ((unsigned int)key[index] << 16) | ((unsigned int)key[index + 1] << 8) | key[index + 2];
            encoded[output++] = alphabet[bits >> 18];
            encoded[output++] = alphabet[(bits >> 12) & 63];
            encoded[output++] = alphabet[(bits >> 6) & 63];
            encoded[output++] = alphabet[bits & 63];
        }

        // A 32-byte key leaves two bytes in the last group. Omit base64 padding.
        unsigned int bits = ((unsigned int)key[index] << 8) | key[index + 1];
        encoded[output++] = alphabet[bits >> 10];
        encoded[output++] = alphabet[(bits >> 4) & 63];
        encoded[output++] = alphabet[(bits & 15) << 2];
        reply(slot, encoded, output);
    }

    // The host copies the key while the callback is active.
    clear_key_bytes(key, sizeof(key));
    clear_key_bytes(encoded, sizeof(encoded));
}
