// A window's picture at the stream's size: each pixel is the mean of the area that it covers.
Texture2D<float4> window : register(t0);
cbuffer Sizes : register(b0) { float2 ratio; };  // the window's pixels for one of the stream

float4 corner(uint n : SV_VertexID) : SV_Position { return float4(n == 2 ? 3 : -1, n == 1 ? 3 : -1, 0, 1); }

float4 mean(float4 at : SV_Position) : SV_Target {
    const float2 from = (at.xy - 0.5) * ratio, to = from + ratio;
    float4 sum = 0;
    for (float y = floor(from.y); y < to.y; ++y) {
        for (float x = floor(from.x); x < to.x; ++x) {
            const float2 share = min(to, float2(x, y) + 1) - max(from, float2(x, y));
            sum += window.Load(int3(x, y, 0)) * share.x * share.y;
        }
    }
    return sum / (ratio.x * ratio.y);
}
