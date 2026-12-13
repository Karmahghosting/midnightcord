/* SPDX-License-Identifier: GPL-3.0-or-later */

#if !defined(_M_X64)
#error The Sunbird DiscordBridge transport targets Windows x64.
#endif

typedef unsigned __int64 AbiSize;
typedef unsigned long Dword;
typedef void *Handle;
typedef void (*Reply)(void *slot, const unsigned char *bytes, AbiSize length);

typedef struct {
    AbiSize internal;
    AbiSize internal_high;
    Dword offset;
    Dword offset_high;
    Handle event;
} Overlapped;

typedef struct {
    Dword size;
    Dword version;
    unsigned char *nonce;
    Dword nonce_length;
    unsigned char *additional_data;
    Dword additional_data_length;
    unsigned char *tag;
    Dword tag_length;
    unsigned char *mac_context;
    Dword mac_context_length;
    Dword aad_bytes;
    AbiSize data_bytes;
    Dword flags;
} CipherInfo;

_Static_assert(sizeof(Dword) == 4, "Windows DWORD layout required");
_Static_assert(sizeof(Overlapped) == 32, "Windows x64 OVERLAPPED layout required");
_Static_assert(sizeof(CipherInfo) == 88, "Windows x64 BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO layout required");

typedef void (__stdcall *WaitCallback)(void *instance, void *context, void *wait, Dword result);

__declspec(dllimport) Handle __stdcall CreateFileW(const unsigned short *path, Dword access, Dword share,
    void *security, Dword disposition, Dword flags, Handle template_file);
__declspec(dllimport) Handle __stdcall CreateEventW(void *security, int manual_reset, int signaled, const unsigned short *name);
__declspec(dllimport) int __stdcall CloseHandle(Handle handle);
__declspec(dllimport) Dword __stdcall GetLastError(void);
__declspec(dllimport) int __stdcall WriteFile(Handle file, const void *input, Dword size, Dword *written, Overlapped *operation);
__declspec(dllimport) Dword __stdcall WaitForSingleObject(Handle object, Dword milliseconds);
__declspec(dllimport) int __stdcall GetOverlappedResult(Handle file, Overlapped *operation, Dword *transferred, int wait);
__declspec(dllimport) int __stdcall CancelIoEx(Handle file, Overlapped *operation);
__declspec(dllimport) void *__stdcall CreateThreadpoolWait(WaitCallback callback, void *context, void *environment);
__declspec(dllimport) void __stdcall SetThreadpoolWait(void *wait, Handle event, const void *deadline);
__declspec(dllimport) void __stdcall CloseThreadpoolWait(void *wait);
__declspec(dllimport) int __stdcall MultiByteToWideChar(unsigned int code_page, Dword flags, const char *input,
    int input_length, unsigned short *output, int output_length);

__declspec(dllimport) long __stdcall BCryptGenRandom(Handle algorithm, unsigned char *bytes, Dword count, Dword flags);
__declspec(dllimport) long __stdcall BCryptOpenAlgorithmProvider(Handle *algorithm, const unsigned short *id,
    const unsigned short *implementation, Dword flags);
__declspec(dllimport) long __stdcall BCryptSetProperty(Handle object, const unsigned short *property,
    const unsigned char *input, Dword size, Dword flags);
__declspec(dllimport) long __stdcall BCryptGenerateSymmetricKey(Handle algorithm, Handle *key, unsigned char *object,
    Dword object_size, const unsigned char *secret, Dword secret_size, Dword flags);
__declspec(dllimport) long __stdcall BCryptEncrypt(Handle key, const unsigned char *input, Dword input_length,
    CipherInfo *info, unsigned char *iv, Dword iv_length, unsigned char *output, Dword output_length,
    Dword *written, Dword flags);
__declspec(dllimport) long __stdcall BCryptDestroyKey(Handle key);
__declspec(dllimport) long __stdcall BCryptCloseAlgorithmProvider(Handle algorithm, Dword flags);

long _InterlockedCompareExchange(volatile long *value, long replacement, long expected);
long _InterlockedExchange(volatile long *value, long replacement);
#pragma intrinsic(_InterlockedCompareExchange, _InterlockedExchange)

enum {
    pipe_id_bytes = 32,
    aes_key_bytes = 32,
    key_text_bytes = 2 * aes_key_bytes,
    max_payload_bytes = 32768,
    nonce_bytes = 12,
    tag_bytes = 16,
    max_frame_bytes = nonce_bytes + max_payload_bytes + tag_bytes,
    write_timeout_ms = 50,
    wait_object_0 = 0,
    error_io_pending = 997,
    open_existing = 3,
    cp_utf8 = 65001,
    mb_err_invalid_chars = 8,
    use_system_preferred_rng = 2,
    generic_write = 0x40000000,
    file_flag_overlapped = 0x40000000,
    security_sqos_present = 0x00100000,
    security_identification = 0x00010000
};

static const char argument_prefix[] = "mcdb1.";
static const unsigned short pipe_prefix[] = L"\\\\.\\pipe\\midnightcord-bridge-";
static const unsigned short algorithm_id[] = L"AES";
static const unsigned short chaining_property[] = L"ChainingMode";
static const unsigned short gcm_mode[] = L"ChainingModeGCM";
static const unsigned char response_ok[] = "ok";
static const unsigned char response_unavailable[] = "unavailable";
static const unsigned char response_invalid[] = "invalid";

enum { argument_header = sizeof(argument_prefix) - 1 + pipe_id_bytes + 1 + key_text_bytes + 1 };

static volatile long enabled;
static volatile long in_use;
static unsigned short path[sizeof(pipe_prefix) / sizeof(pipe_prefix[0]) + pipe_id_bytes];
static unsigned char key_bytes[aes_key_bytes];
static unsigned char frame[max_frame_bytes];
// On asynchronous cancellation, the document and its OVERLAPPED stay pinned until Windows signals completion.
static Overlapped write_operation;

static void clear_bytes(volatile unsigned char *value, AbiSize length)
{
    while (length--) *value++ = 0;
}

static int hex_value(unsigned char value)
{
    if (value >= '0' && value <= '9') return value - '0';
    if (value >= 'a' && value <= 'f') return value - 'a' + 10;
    return -1;
}

static int valid_argument(const unsigned char *input, AbiSize length)
{
    const AbiSize id_start = sizeof(argument_prefix) - 1;
    if (!input || length <= argument_header || length > argument_header + max_payload_bytes
        || input[id_start + pipe_id_bytes] != '.' || input[argument_header - 1] != '\n') return 0;
    for (AbiSize index = 0; index < id_start; index++) {
        if (input[index] != (unsigned char)argument_prefix[index]) return 0;
    }
    for (AbiSize index = id_start; index < argument_header - 1; index++) {
        if (index != id_start + pipe_id_bytes && hex_value(input[index]) < 0) return 0;
    }
    const unsigned char *payload = input + argument_header;
    const AbiSize payload_size = length - argument_header;
    for (AbiSize index = 0; index < payload_size; index++) {
        if (payload[index] == 0) return 0;
    }
    return MultiByteToWideChar(cp_utf8, mb_err_invalid_chars, (const char *)payload, (int)payload_size, 0, 0) > 0;
}

static void prepare_identity(const unsigned char *input)
{
    const AbiSize id_start = sizeof(argument_prefix) - 1;
    const AbiSize name_offset = sizeof(pipe_prefix) / sizeof(pipe_prefix[0]) - 1;
    for (AbiSize index = 0; index < name_offset; index++) path[index] = pipe_prefix[index];
    for (AbiSize index = 0; index < pipe_id_bytes; index++) path[name_offset + index] = input[id_start + index];
    path[name_offset + pipe_id_bytes] = 0;

    const unsigned char *secret = input + id_start + pipe_id_bytes + 1;
    for (unsigned int index = 0; index < aes_key_bytes; index++) {
        const int hi = hex_value(secret[index * 2]);
        const int lo = hex_value(secret[index * 2 + 1]);
        key_bytes[index] = (unsigned char)((hi << 4) | lo);
    }
}

static int encrypt_payload(const unsigned char *payload, Dword length)
{
    Handle algorithm = 0;
    Handle key = 0;
    Dword written = 0;
    int encrypted = 0;
    if (BCryptGenRandom(0, frame, nonce_bytes, use_system_preferred_rng) >= 0
        && BCryptOpenAlgorithmProvider(&algorithm, algorithm_id, 0, 0) >= 0
        && BCryptSetProperty(algorithm, chaining_property, (const unsigned char *)gcm_mode, sizeof(gcm_mode), 0) >= 0
        && BCryptGenerateSymmetricKey(algorithm, &key, 0, 0, key_bytes, aes_key_bytes, 0) >= 0) {
        CipherInfo info = {
            sizeof(CipherInfo), 1, frame, nonce_bytes, 0, 0, frame + nonce_bytes + length, tag_bytes, 0, 0, 0, 0, 0
        };
        encrypted = BCryptEncrypt(key, payload, length, &info, 0, 0, frame + nonce_bytes, length, &written, 0) >= 0
            && written == length;
    }
    if (key) BCryptDestroyKey(key);
    if (algorithm) BCryptCloseAlgorithmProvider(algorithm, 0);
    clear_bytes(key_bytes, sizeof(key_bytes));
    return encrypted;
}

static void release_frame(void)
{
    clear_bytes(frame, sizeof(frame));
    _InterlockedExchange(&in_use, 0);
}

static void __stdcall reap_cancelled_write(void *instance, void *context, void *wait, Dword result)
{
    (void)instance;
    (void)context;
    (void)result;
    SetThreadpoolWait(wait, 0, 0);
    CloseHandle(write_operation.event);
    CloseThreadpoolWait(wait);
    release_frame();
}

typedef enum { write_failed, write_accepted, cleanup_queued } WriteResult;

static WriteResult write_frame(Dword length)
{
    const Handle invalid_handle = (Handle)(AbiSize)-1;
    const Handle pipe = CreateFileW(path, generic_write, 0, 0, open_existing,
        file_flag_overlapped | security_sqos_present | security_identification, 0);
    clear_bytes((volatile unsigned char *)path, sizeof(path));
    if (pipe == invalid_handle) return write_failed;

    const Handle event = CreateEventW(0, 1, 0, 0);
    if (!event) {
        CloseHandle(pipe);
        return write_failed;
    }
    void *wait = CreateThreadpoolWait(reap_cancelled_write, 0, 0);
    if (!wait) {
        CloseHandle(event);
        CloseHandle(pipe);
        return write_failed;
    }
    write_operation.internal = 0;
    write_operation.internal_high = 0;
    write_operation.offset = 0;
    write_operation.offset_high = 0;
    write_operation.event = event;

    int finished = WriteFile(pipe, frame, length, 0, &write_operation);
    if (!finished && GetLastError() == error_io_pending) {
        if (WaitForSingleObject(event, write_timeout_ms) != wait_object_0) {
            CancelIoEx(pipe, &write_operation);
            CloseHandle(pipe);
            // Sunbird keeps native images mapped after unload. The completion callback owns the
            // frame and event until cancellation completes, while the calling thread returns now.
            SetThreadpoolWait(wait, event, 0);
            return cleanup_queued;
        }
        finished = 1;
    }
    Dword written = 0;
    const int accepted = finished && GetOverlappedResult(pipe, &write_operation, &written, 0) && written == length;
    CloseHandle(pipe);
    CloseHandle(event);
    CloseThreadpoolWait(wait);
    return accepted ? write_accepted : write_failed;
}

__declspec(dllexport) int sunbird_native_init(const Dword *api_version)
{
    if (!api_version || *api_version != 1) return 1;
    _InterlockedExchange(&enabled, 1);
    return 0;
}

__declspec(dllexport) void sunbird_native_unload(void)
{
    _InterlockedExchange(&enabled, 0);
}

__declspec(dllexport) void midnightcord_bridge_publish(const unsigned char *input, AbiSize length, Reply reply, void *slot)
{
    if (!reply) return;
    if (!valid_argument(input, length)) {
        reply(slot, response_invalid, sizeof(response_invalid) - 1);
        return;
    }
    if (_InterlockedCompareExchange(&enabled, 0, 0) == 0 || _InterlockedCompareExchange(&in_use, 1, 0) != 0) {
        reply(slot, response_unavailable, sizeof(response_unavailable) - 1);
        return;
    }

    prepare_identity(input);
    const Dword payload_length = (Dword)(length - argument_header);
    WriteResult result = write_failed;
    if (encrypt_payload(input + argument_header, payload_length) && _InterlockedCompareExchange(&enabled, 0, 0) != 0) {
        result = write_frame(payload_length + nonce_bytes + tag_bytes);
    } else {
        clear_bytes((volatile unsigned char *)path, sizeof(path));
    }
    if (result != cleanup_queued) release_frame();
    if (result == write_accepted) reply(slot, response_ok, sizeof(response_ok) - 1);
    else reply(slot, response_unavailable, sizeof(response_unavailable) - 1);
}
