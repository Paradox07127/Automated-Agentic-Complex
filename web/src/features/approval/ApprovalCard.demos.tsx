import { APPROVALS, pick } from '../../mock/fixtures';
import { A1, A2, A3 } from '../../mock/fixtures/ids';
import type { ApprovalCardProps } from './ApprovalCard';

export const ApprovalCardDemos: Array<{ name: string; props: ApprovalCardProps }> = [
  { name: 'normal', props: { approval: pick(APPROVALS, A2), position: { index: 2, total: 3 } } },
  { name: 'danger', props: { approval: pick(APPROVALS, A1), onOpenSession: () => {} } },
  { name: 'urgent', props: { approval: { ...pick(APPROVALS, A3), seconds_left: 8 }, position: { index: 1, total: 3 } } },
  { name: 'expired', props: { approval: { ...pick(APPROVALS, A3), seconds_left: 0 } } },
  {
    name: 'long-cmd',
    props: {
      approval: {
        ...pick(APPROVALS, A3),
        cmd: 'swift test --filter HostLinkTests --parallel --num-workers 4 --skip-build -Xswiftc -warnings-as-errors --enable-code-coverage && xcrun llvm-cov report .build/debug/CompanionPackageTests.xctest/Contents/MacOS/CompanionPackageTests -instr-profile .build/debug/codecov/default.profdata',
      },
    },
  },
];
