import {
  rehypeMathAnchors,
  remarkActionAndTurboBadges,
  remarkCalloutAlerts,
  remarkHeadingSlugs,
} from '@local/dsh-better-shared/markdown';

export { remarkCalloutAlerts as remarkPlanAlerts };

export function rehypePlanMathAnchors() {
  return rehypeMathAnchors();
}

export function remarkPlanHeadingSlugs({ prefix = '' } = {}) {
  return remarkHeadingSlugs({ prefix, alwaysAssignId: false });
}

export function remarkPlanBadges() {
  return remarkActionAndTurboBadges({ isWorkflow: false });
}
