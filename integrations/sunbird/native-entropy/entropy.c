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

enum { nonce_length = 12, message_salt_length = 32 };

/* Sunbird copies the response before the callback returns. */
static volatile long random_in_use;
static unsigned char random_bytes[message_salt_length];
static unsigned char hex_random[message_salt_length * 2];

static void clear_key_bytes(volatile unsigned char *bytes, AbiSize length)
{
    for (AbiSize index = 0; index < length; index++) bytes[index] = 0;
}

__declspec(dllexport) int sunbird_native_init(const SunbirdApiHeader *api)
{
    return api != 0 && api->version == 1 ? 0 : 1;
}

static void random_hex(unsigned long length, AbiSize argument_length, Reply reply, void *slot)
{
    if (argument_length != 0 || reply == 0 || _InterlockedCompareExchange(&random_in_use, 1, 0) != 0) return;

    const unsigned long bcrypt_use_system_preferred_rng = 0x00000002;
    if (BCryptGenRandom(0, random_bytes, length, bcrypt_use_system_preferred_rng) == 0) {
        static const unsigned char digits[] = "0123456789abcdef";
        for (AbiSize index = 0; index < length; index++) {
            hex_random[index * 2] = digits[random_bytes[index] >> 4];
            hex_random[index * 2 + 1] = digits[random_bytes[index] & 15];
        }
        reply(slot, hex_random, length * 2);
    }
    clear_key_bytes(hex_random, sizeof(hex_random));
    clear_key_bytes(random_bytes, sizeof(random_bytes));
    _InterlockedExchange(&random_in_use, 0);
}

__declspec(dllexport) void midnightcord_cloud_nonce(const unsigned char *argument,
    AbiSize argument_length, Reply reply, void *slot)
{
    (void)argument;
    random_hex(nonce_length, argument_length, reply, slot);
}

__declspec(dllexport) void midnightcord_encrypted_message_salt(const unsigned char *argument,
    AbiSize argument_length, Reply reply, void *slot)
{
    (void)argument;
    random_hex(message_salt_length, argument_length, reply, slot);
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
