import { z } from 'zod';

export const maximumGameTips = 50;
export const maximumTipLength = 80;

function validTip(message: string, context: z.RefinementCtx) {
  const stack: string[] = [];
  let valid = true;
  const plain = message.replace(/<[^<>]*>/g, tag => {
    if (tag === '<b>') stack.push('b');
    else if (/^<color=#[\da-fA-F]{6}>$/.test(tag)) stack.push('color');
    else if (tag === '</b>' || tag === '</color>') valid &&= stack.pop() === tag.slice(2, -1);
    else valid = false;
    return '';
  });
  if (!valid || stack.length || /[<>]/.test(plain)) {
    context.addIssue({ code: 'custom', message: 'Use matched <b> and <color=#RRGGBB> TMP tags only.' });
  }
  if (!plain.trim() || plain.length > maximumTipLength || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(plain)) {
    context.addIssue({ code: 'custom', message: 'Enter 1–80 visible characters on one line.' });
  }
}

export const gameTipsConfigSchema = z.strictObject({
  tips: z.array(z.strictObject({
    message: z.string().max(256).superRefine(validTip),
    displayOrder: z.number().int().min(1).max(9999),
    enabled: z.boolean(),
  })).max(maximumGameTips),
});

export const defaultGameTips: z.infer<typeof gameTipsConfigSchema> = {
  tips: [
    'Hold any color button for <b><color=#975900>0.5 seconds</color></b> to Auto Play!',
    'Share your <b><color=#975900>QR code</color></b> to invite friends!',
    'Gift <b><color=#975900>duplicate costumes</color></b> to friends!',
    'Use <b><color=#975900>clovers</color></b> to help your friends!',
  ].map((message, index) => ({ message, displayOrder: index + 1, enabled: true })),
};
