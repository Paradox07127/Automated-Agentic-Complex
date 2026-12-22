import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { fromApproval } from '../../src/domain/adapt';
import { ApprovalCard, DiffPreview } from '../../src/features/approval';
import { NOW } from '../../src/mock/fixtures';
import { A2 } from '../../src/mock/fixtures/ids';
import { WIRE_APPROVALS } from '../../src/mock/fixtures/wire/work';

// A Write / Edit card previews the new content agentd sent: only its head when agentd cut it, and never as a diff.

afterEach(cleanup);

describe('approval content preview', () => {
  it('a preview agentd cut short says so and gives the full length', () => {
    const wire = { ...WIRE_APPROVALS.find((a) => a.request_id === A2)!, tool_name: 'Write', content_preview: 'line\n'.repeat(80), content_preview_truncated: true, content_preview_length: 5000 };
    const { container } = render(<ApprovalCard approval={fromApproval(wire, NOW)} />);
    const preview = container.querySelector('[data-stub="DiffPreview"]')!;
    expect(preview.textContent).toContain('内容已截断');
    expect(preview.textContent).toContain('5000');
  });

  it('content with hunk-like lines is still a content preview, without added or removed counts', () => {
    const { container } = render(<DiffPreview preview={'@@ -1,2 +1,2 @@\n-old\n+new\n'} />);
    const preview = container.querySelector('[data-stub="DiffPreview"]')!;
    expect(preview.textContent).toContain('内容预览');
    expect(preview.textContent).not.toContain('差异预览');
    expect(preview.textContent).not.toContain('−1');
  });
});
