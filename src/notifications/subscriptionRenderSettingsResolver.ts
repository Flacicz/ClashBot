import type { SubscriptionRepo } from '../database/repos/subscriptionRepo.js';
import {
    DEFAULT_NEW_SUBSCRIPTION_MIRROR_RULE_ENABLED,
    DEFAULT_TIMEZONE_OFFSET_HOURS,
} from '../models/subscription.js';

export class SubscriptionRenderSettingsResolver {
    private readonly subscriptionRepo?: SubscriptionRepo;

    constructor(subscriptionRepo?: SubscriptionRepo) {
        if (subscriptionRepo !== undefined) {
            this.subscriptionRepo = subscriptionRepo;
        }
    }

    resolveMirrorRuleEnabled(subscriptionId: number): boolean {
        if (this.subscriptionRepo === undefined) {
            return DEFAULT_NEW_SUBSCRIPTION_MIRROR_RULE_ENABLED;
        }
        const subscription = this.subscriptionRepo.getSubscriptionById(subscriptionId);
        return subscription?.mirrorRuleEnabled ?? DEFAULT_NEW_SUBSCRIPTION_MIRROR_RULE_ENABLED;
    }

    resolveTimezoneOffsetHours(subscriptionId: number): number {
        const subscription = this.subscriptionRepo?.getSubscriptionById(subscriptionId);
        return subscription?.timezoneOffsetHours ?? DEFAULT_TIMEZONE_OFFSET_HOURS;
    }
}
