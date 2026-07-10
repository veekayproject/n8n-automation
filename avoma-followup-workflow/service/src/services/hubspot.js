// HubSpot — log the sent email as an engagement and associate it with the
// contact, company, and deal. Best-effort: failures are non-fatal (audited).
import config from '../config.js';
import { httpJson } from '../lib/retry.js';

const BASE = 'https://api.hubapi.com';

function headers() {
  return { Authorization: `Bearer ${config.hubspot.token}`, 'Content-Type': 'application/json' };
}

export async function findContactByEmail(email) {
  if (!email) return null;
  const res = await httpJson(`${BASE}/crm/v3/objects/contacts/search`, {
    method: 'POST', headers: headers(),
    body: JSON.stringify({
      filterGroups: [{ filters: [{ propertyName: 'email', operator: 'EQ', value: email }] }],
      properties: ['email', 'firstname', 'lastname', 'company', 'associatedcompanyid'],
      limit: 1,
    }),
  }, { label: 'hubspot.findContact', attempts: 3 });
  return res?.results?.[0] || null;
}

async function primaryAssociation(objectType, id, toType) {
  try {
    const res = await httpJson(`${BASE}/crm/v4/objects/${objectType}/${id}/associations/${toType}`, { headers: headers() }, { label: 'hubspot.assoc' });
    return res?.results?.[0]?.toObjectId || null;
  } catch { return null; }
}

// Log an outbound email engagement (v3 emails object) + associate.
export async function logEmail({ contactId, companyId, dealId, subject, bodyHtml, toEmail, timestamp, ownerEmail }) {
  const properties = {
    hs_timestamp: timestamp || new Date().toISOString(),
    hs_email_direction: 'EMAIL',
    hs_email_status: 'SENT',
    hs_email_subject: subject,
    hs_email_html: bodyHtml,
    hs_email_text: subject,
    hs_email_to_email: toEmail,
  };
  const associations = [];
  const assoc = (id, typeId) => associations.push({ to: { id }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: typeId }] });
  // Standard association type ids: email→contact 198, email→company 186, email→deal 210.
  if (contactId) assoc(contactId, 198);
  if (companyId) assoc(companyId, 186);
  if (dealId) assoc(dealId, 210);

  const res = await httpJson(`${BASE}/crm/v3/objects/emails`, {
    method: 'POST', headers: headers(), body: JSON.stringify({ properties, associations }),
  }, { label: 'hubspot.logEmail', attempts: 3 });
  return res?.id || null;
}

// Resolve contact → company → open deal for the given prospect email.
export async function resolveCrmContext(prospectEmail) {
  if (!config.hubspot.enabled || !config.hubspot.token) return {};
  const contact = await findContactByEmail(prospectEmail);
  if (!contact) return {};
  const companyId = contact.properties?.associatedcompanyid || await primaryAssociation('contacts', contact.id, 'companies');
  const dealId = await primaryAssociation('contacts', contact.id, 'deals');
  const recordUrl = config.hubspot.portalId
    ? `https://app.hubspot.com/contacts/${config.hubspot.portalId}/contact/${contact.id}`
    : null;
  return { contactId: contact.id, companyId, dealId, recordUrl };
}
