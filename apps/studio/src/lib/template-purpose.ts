const PURPOSES: Readonly<Record<string, string>> = {
  commerce: 'Orders & shipping',
  operations: 'Orders & shipping',
  subscriptions: 'Billing & renewals',
  reviews: 'Support & reviews',
  helpdesk: 'Support & reviews',
  support: 'Support & reviews',
  campaigns: 'Marketing & tests',
  convert: 'Marketing & tests',
  crm: 'Sales & leads',
  payments: 'Billing & renewals',
  estate: 'Several apps',
};

/** What a template is for. The two template sources write their categories differently. */
export function purposeName(category: string): string {
  return PURPOSES[category.toLowerCase()] ?? 'Other';
}

export function isTemplatePurpose(value: string): boolean {
  return value === 'Other' || Object.values(PURPOSES).includes(value);
}
