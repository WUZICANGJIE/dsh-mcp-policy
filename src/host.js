import {installPolicy} from './policy.js';
import {mountService} from './service.js';

export const inject = ['profileContext', 'tools', 'systemPrompt', 'typert'];

export function apply(ctx) {
  mountService(ctx, installPolicy);
}
