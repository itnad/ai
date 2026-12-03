'use server';

import { redirect } from 'next/navigation';
import { requireEmployee } from '@/lib/auth';
import { addLeave, deleteLeave, confirmMonth } from '@/lib/data';
import { currentYm, formatYmKo, formatDatesShort, isValidYm } from '@/lib/dates';
import { typeLabel } from '@/lib/leave';
import { withFlash, fmtDays } from '@/lib/url';

export async function addLeaveAction(formData) {
  const emp = await requireEmployee();
  const result = await addLeave({
    employeeId: emp.id,
    type: formData.get('type'),
    dates: formData.getAll('dates'),
    memo: formData.get('memo'),
  });
  const backYm = isValidYm(formData.get('ym')) ? formData.get('ym') : currentYm();
  if (result.error) redirect(withFlash(`/me?ym=${backYm}`, { err: result.error }));
  const label = `${formatDatesShort(formData.getAll('dates'))} ${typeLabel(formData.get('type'))}`;
  redirect(withFlash(`/me?ym=${result.ym}`, { msg: `${label} ${fmtDays(result.days)}일을 등록했어요.` }));
}

export async function deleteLeaveAction(formData) {
  const emp = await requireEmployee();
  const result = await deleteLeave({ recordId: Number(formData.get('id')), employeeId: emp.id });
  const ym = isValidYm(formData.get('ym')) ? formData.get('ym') : currentYm();
  redirect(withFlash(`/me?ym=${ym}`, result.error ? { err: result.error } : { msg: '기록을 삭제했어요.' }));
}

export async function confirmAction(formData) {
  const emp = await requireEmployee();
  const ym = formData.get('ym');
  if (!isValidYm(ym) || ym > currentYm()) redirect(withFlash('/me', { err: '지난 달이나 이번 달만 입력 완료할 수 있어요.' }));
  await confirmMonth(emp.id, ym);
  redirect(withFlash(`/me?ym=${ym}`, { msg: `${formatYmKo(ym)} 입력 완료! 감사합니다.` }));
}
