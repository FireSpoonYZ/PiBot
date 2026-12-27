// In-process encoder only. Screen access stays in SessionAgent on its verified desktop.
#include <windows.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mferror.h>
#include <mftransform.h>
#include <codecapi.h>
#include <wmcodecdsp.h>
#include <wrl/client.h>
#include <new>

using Microsoft::WRL::ComPtr;
#define CHECK(expr) do { HRESULT hr_ = (expr); if (FAILED(hr_)) return hr_; } while (0)

struct Encoder {
    ComPtr<IMFTransform> transform;
    int width, height, fps;
    LONGLONG index = 0;
    bool started = false;
    bool initialized = false;

    ~Encoder() {
        transform.Reset();
        if (started) MFShutdown();
        if (initialized) CoUninitialize();
    }

    HRESULT open(int w, int h, int rate, int kbps) {
        width = w;
        height = h;
        fps = rate;
        HRESULT co = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
        if (FAILED(co) && co != RPC_E_CHANGED_MODE) return co;
        initialized = SUCCEEDED(co);
        CHECK(MFStartup(MF_VERSION, MFSTARTUP_LITE));
        started = true;
        CHECK(CoCreateInstance(CLSID_CMSH264EncoderMFT, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&transform)));
        ComPtr<ICodecAPI> control;
        CHECK(transform.As(&control));
        VARIANT option{};
        option.vt = VT_BOOL;
        option.boolVal = VARIANT_TRUE;
        CHECK(control->SetValue(&CODECAPI_AVLowLatencyMode, &option));
        option.vt = VT_UI4;
        option.ulVal = rate;
        CHECK(control->SetValue(&CODECAPI_AVEncMPVGOPSize, &option));
        ComPtr<IMFMediaType> out, in;
        CHECK(MFCreateMediaType(&out));
        CHECK(out->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video));
        CHECK(out->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_H264));
        CHECK(out->SetUINT32(MF_MT_AVG_BITRATE, kbps > 0 ? kbps * 1000 : 4000000));
        CHECK(out->SetUINT32(MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_Base));
        CHECK(out->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive));
        CHECK(MFSetAttributeSize(out.Get(), MF_MT_FRAME_SIZE, w, h));
        CHECK(MFSetAttributeRatio(out.Get(), MF_MT_FRAME_RATE, rate, 1));
        CHECK(MFSetAttributeRatio(out.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1));
        CHECK(transform->SetOutputType(0, out.Get(), 0));
        CHECK(MFCreateMediaType(&in));
        CHECK(in->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video));
        CHECK(in->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_NV12));
        CHECK(in->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive));
        CHECK(MFSetAttributeSize(in.Get(), MF_MT_FRAME_SIZE, w, h));
        CHECK(MFSetAttributeRatio(in.Get(), MF_MT_FRAME_RATE, rate, 1));
        CHECK(MFSetAttributeRatio(in.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1));
        CHECK(transform->SetInputType(0, in.Get(), 0));
        CHECK(transform->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0));
        return transform->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0);
    }

    HRESULT encode(const BYTE* bgra, int stride, BYTE* bytes, DWORD capacity, DWORD* length) {
        if (stride < width * 4) return E_INVALIDARG;
        const DWORD size = width * height * 3 / 2;
        ComPtr<IMFMediaBuffer> src, dst;
        ComPtr<IMFSample> input, output;
        CHECK(MFCreateMemoryBuffer(size, &src));
        BYTE* y;
        CHECK(src->Lock(&y, nullptr, nullptr));
        BYTE* uv = y + width * height;
        for (int row = 0; row < height; row++) {
            const BYTE* p = bgra + stride * row;
            for (int col = 0; col < width; col++, p += 4) {
                int b = p[0], g = p[1], r = p[2];
                *y++ = ((66 * r + 129 * g + 25 * b + 128) >> 8) + 16;
                if (((row | col) & 1) == 0) {
                    *uv++ = ((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128;
                    *uv++ = ((112 * r - 94 * g - 18 * b + 128) >> 8) + 128;
                }
            }
        }
        CHECK(src->Unlock());
        CHECK(src->SetCurrentLength(size));
        CHECK(MFCreateSample(&input));
        CHECK(input->AddBuffer(src.Get()));
        CHECK(input->SetSampleTime(index++ * 10000000 / fps));
        CHECK(input->SetSampleDuration(10000000 / fps));
        CHECK(transform->ProcessInput(0, input.Get(), 0));
        MFT_OUTPUT_STREAM_INFO info{};
        CHECK(transform->GetOutputStreamInfo(0, &info));
        CHECK(MFCreateMemoryBuffer(max(info.cbSize, capacity), &dst));
        CHECK(MFCreateSample(&output));
        CHECK(output->AddBuffer(dst.Get()));
        MFT_OUTPUT_DATA_BUFFER data{};
        data.pSample = output.Get();
        DWORD status = 0;
        HRESULT result = transform->ProcessOutput(0, 1, &data, &status);
        if (data.pEvents) data.pEvents->Release();
        if (result == MF_E_TRANSFORM_NEED_MORE_INPUT) return S_OK;
        CHECK(result);
        BYTE* encoded;
        DWORD count;
        CHECK(dst->Lock(&encoded, nullptr, &count));
        if (count <= capacity) memcpy(bytes, encoded, count);
        CHECK(dst->Unlock());
        if (count > capacity) return MF_E_BUFFERTOOSMALL;
        *length = count;
        return S_OK;
    }
};

extern "C" __declspec(dllexport) Encoder* OpenAvc(int width, int height, int fps, int kbps) {
    auto encoder = new (std::nothrow) Encoder();
    if (encoder && FAILED(encoder->open(width, height, fps, kbps))) {
        delete encoder;
        return nullptr;
    }
    return encoder;
}

extern "C" __declspec(dllexport) int EncodeAvc(Encoder* encoder, BYTE* bgra, int stride, BYTE* bytes, DWORD capacity) {
    DWORD length = 0;
    return FAILED(encoder->encode(bgra, stride, bytes, capacity, &length)) ? -1 : static_cast<int>(length);
}

extern "C" __declspec(dllexport) void CloseAvc(Encoder* encoder) {
    delete encoder;
}
