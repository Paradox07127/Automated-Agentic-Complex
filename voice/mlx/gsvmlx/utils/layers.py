"""Layers of the SoVITS modules, named as in its checkpoint. They take (B, C, T) as torch does; MLX convolves (B, T, C) with
weights (out, kernel, in). Linear weights are (out, in)."""

import mlx.core as mx
import mlx.nn as nn


def mish(x):
    return x * mx.tanh(mx.log1p(mx.exp(mx.minimum(x, mx.array(30.0, x.dtype)))))


class LayerNormChannels(nn.Module):
    """LayerNorm over the channels of (B, C, T)."""

    def __init__(self, channels):
        super().__init__()
        self.gamma = mx.ones((channels,))
        self.beta = mx.zeros((channels,))

    def __call__(self, x):
        return mx.fast.layer_norm(x.transpose(0, 2, 1), self.gamma, self.beta, 1e-5).transpose(0, 2, 1)


class Linear(nn.Module):
    """nn.Linear without its fused multiply-add, which rounds differently."""

    def __init__(self, in_dim, out_dim):
        super().__init__()
        self.weight = mx.zeros((out_dim, in_dim))
        self.bias = mx.zeros((out_dim,))

    def __call__(self, x):
        return x @ self.weight.T + self.bias


class Conv1d(nn.Module):
    def __init__(self, in_ch, out_ch, k, stride=1, padding=0, dilation=1):
        super().__init__()
        self.weight = mx.zeros((out_ch, k, in_ch))
        self.bias = mx.zeros((out_ch,))
        self.stride, self.padding, self.dilation = stride, padding, dilation

    def __call__(self, x):
        x = mx.pad(x.transpose(0, 2, 1), [(0, 0), (self.padding, self.padding), (0, 0)])
        out = mx.conv1d(x, self.weight.astype(x.dtype), stride=self.stride, dilation=self.dilation)
        return out.transpose(0, 2, 1) + self.bias[None, :, None].astype(out.dtype)


class ConvTranspose1d(nn.Module):
    def __init__(self, in_ch, out_ch, k, stride, padding):
        super().__init__()
        self.weight = mx.zeros((out_ch, k, in_ch))
        self.bias = mx.zeros((out_ch,))
        self.stride, self.padding = stride, padding

    def __call__(self, x):
        out = mx.conv_transpose1d(x.transpose(0, 2, 1), self.weight.astype(x.dtype), stride=self.stride, padding=self.padding)
        return out.transpose(0, 2, 1) + self.bias[None, :, None].astype(out.dtype)


class Conv1dGLU(nn.Module):
    """Convolution, GLU and residual."""

    def __init__(self, channels, kernel_size):
        super().__init__()
        self.conv1 = Conv1d(channels, channels * 2, kernel_size, padding=kernel_size // 2)

    def __call__(self, x):
        a, b = mx.split(self.conv1(x), 2, axis=1)
        return x + a * mx.sigmoid(b)


class ResBlock1(nn.Module):
    def __init__(self, channels, kernel_size, dilation=(1, 3, 5)):
        super().__init__()
        self.convs1 = [Conv1d(channels, channels, kernel_size, dilation=d, padding=(kernel_size - 1) * d // 2) for d in dilation]
        self.convs2 = [Conv1d(channels, channels, kernel_size, padding=(kernel_size - 1) // 2) for _ in dilation]

    def __call__(self, x):
        for c1, c2 in zip(self.convs1, self.convs2):
            x = c2(nn.leaky_relu(c1(nn.leaky_relu(x, 0.1)), 0.1)) + x
        return x


class WN(nn.Module):
    """WaveNet stack conditioned on g through cond_layer."""

    def __init__(self, hidden, kernel_size, n_layers, gin_channels):
        super().__init__()
        self.hidden = hidden
        self.cond_layer = Conv1d(gin_channels, 2 * hidden * n_layers, 1)
        self.in_layers = [Conv1d(hidden, 2 * hidden, kernel_size, padding=kernel_size // 2) for _ in range(n_layers)]
        self.res_skip_layers = [Conv1d(hidden, 2 * hidden if i < n_layers - 1 else hidden, 1) for i in range(n_layers)]

    def __call__(self, x, x_mask, g):
        output = mx.zeros_like(x)
        for x_in, skip, g_l in zip(self.in_layers, self.res_skip_layers, mx.split(self.cond_layer(g), len(self.in_layers), axis=1)):
            act = x_in(x) + g_l
            out = skip(mx.tanh(act[:, :self.hidden]) * mx.sigmoid(act[:, self.hidden:]))
            if skip is not self.res_skip_layers[-1]:
                x = (x + out[:, :self.hidden]) * x_mask
                out = out[:, self.hidden:]
            output = output + out
        return output * x_mask
