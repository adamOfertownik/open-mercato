import type { MessageRecipient } from '../data/entities'

type RecipientVisibilityRow = Pick<MessageRecipient, 'recipientType' | 'recipientUserId'>

export function isRecipientVisibleToActor(
  recipient: RecipientVisibilityRow,
  senderUserId: string,
  actorUserId: string | null | undefined,
): boolean {
  if (recipient.recipientType !== 'bcc') return true
  if (!actorUserId) return false
  return actorUserId === senderUserId || actorUserId === recipient.recipientUserId
}

export function filterRecipientsVisibleToActor<T extends RecipientVisibilityRow>(
  recipients: T[],
  senderUserId: string,
  actorUserId: string | null | undefined,
): T[] {
  return recipients.filter((recipient) => isRecipientVisibleToActor(recipient, senderUserId, actorUserId))
}
