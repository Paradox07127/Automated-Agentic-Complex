"""ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60 on cuda, mps or cpu. Output is the native SOMA-30 KimodoMotionRep inverse, without post-processing."""
import torch

from backend_common import TEXT_DIM, NoText, SomaBackend, load_on, skip_llm2vec

skip_llm2vec('ardy')
from ardy import constraints  # noqa: E402
from ardy.model import load_model  # noqa: E402

CROP_HISTORY_LENGTH = 240  # 30 fps * 10 s window minus 60-frame generation horizon


class ArdyBackend(SomaBackend):
    cs = constraints
    model_name = 'ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60'
    min_steps = 1
    default_steps = 8
    join_weight = 1.0  # at 2 the held frames often outweigh the words of the next act

    def __init__(self, device, text):
        """text: a LazyTextEncoder."""
        self.device, self.text = device, text
        self.model = load_on(device, lambda d: load_model(self.model_name, device=d, text_encoder=NoText()))
        self.max_steps = int(self.model.diffusion.num_base_steps)
        self.sk = self.model.skeleton
        # The neutral pose, its feet on the ground.
        neutral = self.sk.neutral_joints.to(device).float().clone()
        neutral[:, 1] -= neutral[list(self.sk.foot_joint_idx), 1].min()
        self._set_reference(neutral[None], torch.eye(3, device=device).expand(1, len(neutral), 3, 3).clone())

    def _headings(self, yaws):
        return yaws

    def _part(self, feat, frames, steps, weights, heading, obs, mask):
        """The normalized features [1, frames, D] of one part; feat None: an empty prompt."""
        dev = self.device
        return self.model(
            [''],
            frames,
            num_denoising_steps=steps,
            pad_mask=torch.ones((1, frames), dtype=torch.bool, device=dev),
            first_heading_angle=heading,
            motion_mask=mask,
            observed_motion=obs,
            cfg_weight=weights if feat is not None else (0.0, weights[1]),
            text_feat=torch.zeros(1, 1, TEXT_DIM, device=dev) if feat is None else feat,
            text_pad_mask=torch.full((1, 1), feat is not None, device=dev, dtype=torch.bool),
            progress_bar=lambda x: x,
            crop_history_length=CROP_HISTORY_LENGTH,
        )
