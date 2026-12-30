/**
 * @fileoverview Curated Socrata portals and the jurisdictions they serve.
 * @module services/socrata/known-portals
 */

import type { PortalEntry } from './types.js';

/** Discovery catalog indexing a portal, independent of the place it serves. */
export type DiscoveryCatalog = 'us' | 'eu';

type KnownPortal = Omit<PortalEntry, 'datasetCount'> & {
  /** Discovery catalog that indexes this portal. Defaults to `'us'`. */
  catalog?: DiscoveryCatalog;
};

/**
 * Curated list of well-known Socrata portals.
 * The Discovery API no longer exposes a /domains listing endpoint (returns 404),
 * so membership is static; per-portal dataset counts are fetched live from the
 * portal's Discovery catalog (US or EU) and cached by SocrataService.
 *
 * Every domain is a live Discovery-catalog member — verified 2026-12-28 via
 * `?domains=<domain>&search_context=<domain>&only=dataset&limit=0` returning
 * 200 with a resultSetSize (the same scope SocrataService uses) and
 * direct SODA access without off-host redirect. A zero count is honest signal
 * (the portal exposes no dataset-type assets to the catalog), not a dead
 * portal; a 404 "Domain not found" is a dead one. Each entry is the host the
 * portal serves SODA from without a redirect (`data.sfgov.org` 301s to
 * `data.sf.gov`). Re-verify with the same probe before changing membership.
 */
export const KNOWN_PORTALS: ReadonlyArray<KnownPortal> = [
  // Cities
  {
    domain: 'data.cityofnewyork.us',
    organization: 'City of New York',
    location: 'New York City (NYC), New York (NY), United States',
  },
  {
    domain: 'data.cityofchicago.org',
    organization: 'City of Chicago',
    location: 'Chicago, Illinois (IL), United States',
  },
  {
    domain: 'data.lacity.org',
    organization: 'City of Los Angeles',
    location: 'Los Angeles (LA), California (CA), United States',
  },
  {
    domain: 'www.dallasopendata.com',
    organization: 'City of Dallas',
    location: 'Dallas, Texas (TX), United States',
  },
  {
    domain: 'data.sf.gov',
    organization: 'City and County of San Francisco',
    location: 'San Francisco (SF), California (CA), United States',
  },
  {
    domain: 'data.seattle.gov',
    organization: 'City of Seattle',
    location: 'Seattle, Washington (WA), United States',
  },
  {
    domain: 'data.austintexas.gov',
    organization: 'City of Austin, TX',
    location: 'Austin, Texas (TX), United States',
  },
  {
    domain: 'data.oaklandca.gov',
    organization: 'City of Oakland',
    location: 'Oakland, California (CA), United States',
  },
  {
    domain: 'data.nola.gov',
    organization: 'City of New Orleans',
    location: 'New Orleans (NOLA), Louisiana (LA), United States',
  },
  {
    domain: 'data.kcmo.org',
    organization: 'City of Kansas City, MO',
    location: 'Kansas City (KCMO), Missouri (MO), United States',
  },
  {
    domain: 'data.cincinnati-oh.gov',
    organization: 'City of Cincinnati',
    location: 'Cincinnati, Ohio (OH), United States',
  },
  {
    domain: 'data.honolulu.gov',
    organization: 'City and County of Honolulu',
    location: 'Honolulu, Hawaii (HI), United States',
  },
  {
    domain: 'data.cambridgema.gov',
    organization: 'City of Cambridge, MA',
    location: 'Cambridge, Massachusetts (MA), United States',
  },
  {
    domain: 'data.providenceri.gov',
    organization: 'City of Providence, RI',
    location: 'Providence, Rhode Island (RI), United States',
  },
  {
    domain: 'data.brla.gov',
    organization: 'City of Baton Rouge, LA',
    location: 'Baton Rouge, Louisiana (LA), United States',
  },
  {
    domain: 'data.norfolk.gov',
    organization: 'City of Norfolk, VA',
    location: 'Norfolk, Virginia (VA), United States',
  },
  {
    domain: 'data.mesaaz.gov',
    organization: 'City of Mesa, AZ',
    location: 'Mesa, Arizona (AZ), United States',
  },
  {
    domain: 'data.bloomington.in.gov',
    organization: 'City of Bloomington, IN',
    location: 'Bloomington, Indiana (IN), United States',
  },
  {
    domain: 'data.buffalony.gov',
    organization: 'City of Buffalo, NY',
    location: 'Buffalo, New York (NY), United States',
  },
  {
    domain: 'data.everettwa.gov',
    organization: 'City of Everett, WA',
    location: 'Everett, Washington (WA), United States',
  },
  // States
  {
    domain: 'data.ny.gov',
    organization: 'State of New York',
    location: 'New York (NY), United States',
  },
  {
    domain: 'health.data.ny.gov',
    organization: 'New York State Department of Health',
    location: 'New York (NY), United States',
  },
  {
    domain: 'data.texas.gov',
    organization: 'State of Texas',
    location: 'Texas (TX), United States',
  },
  {
    domain: 'data.wa.gov',
    organization: 'State of Washington',
    location: 'Washington (WA), United States',
  },
  {
    domain: 'data.colorado.gov',
    organization: 'State of Colorado',
    location: 'Colorado (CO), United States',
  },
  {
    domain: 'data.oregon.gov',
    organization: 'State of Oregon',
    location: 'Oregon (OR), United States',
  },
  {
    domain: 'data.ct.gov',
    organization: 'State of Connecticut',
    location: 'Connecticut (CT), United States',
  },
  {
    domain: 'data.illinois.gov',
    organization: 'State of Illinois',
    location: 'Illinois (IL), United States',
  },
  {
    domain: 'opendata.maryland.gov',
    organization: 'State of Maryland',
    location: 'Maryland (MD), United States',
  },
  {
    domain: 'data.pa.gov',
    organization: 'Commonwealth of Pennsylvania',
    location: 'Pennsylvania (PA), United States',
  },
  {
    domain: 'data.nj.gov',
    organization: 'State of New Jersey',
    location: 'New Jersey (NJ), United States',
  },
  {
    domain: 'data.delaware.gov',
    organization: 'State of Delaware',
    location: 'Delaware (DE), United States',
  },
  {
    domain: 'data.vermont.gov',
    organization: 'State of Vermont',
    location: 'Vermont (VT), United States',
  },
  {
    domain: 'data.mo.gov',
    organization: 'State of Missouri',
    location: 'Missouri (MO), United States',
  },
  {
    domain: 'healthdata.tn.gov',
    organization: 'State of Tennessee Department of Health',
    location: 'Tennessee (TN), United States',
  },
  // Counties & regional
  {
    domain: 'data.kingcounty.gov',
    organization: 'King County, WA',
    location: 'King County, Washington (WA), United States',
  },
  {
    domain: 'open.piercecountywa.gov',
    organization: 'Pierce County, WA',
    location: 'Pierce County, Washington (WA), United States',
  },
  {
    domain: 'datacatalog.cookcountyil.gov',
    organization: 'Cook County, IL',
    location: 'Cook County, Illinois (IL), United States',
  },
  {
    domain: 'data.montgomerycountymd.gov',
    organization: 'Montgomery County, MD',
    location: 'Montgomery County, Maryland (MD), United States',
  },
  {
    domain: 'data.sccgov.org',
    organization: 'County of Santa Clara, CA',
    location: 'Santa Clara County, California (CA), United States',
  },
  {
    domain: 'data.ramseycountymn.gov',
    organization: 'Ramsey County, MN',
    location: 'Ramsey County, Minnesota (MN), United States',
  },
  {
    domain: 'data.bayareametro.gov',
    organization: 'Metropolitan Transportation Commission (Bay Area Metro)',
    location: 'San Francisco Bay Area, California (CA), United States',
  },
  // Federal agencies
  {
    domain: 'data.cdc.gov',
    organization: 'Centers for Disease Control and Prevention',
    location: 'United States',
  },
  {
    domain: 'data.energystar.gov',
    organization: 'U.S. EPA ENERGY STAR',
    location: 'United States',
  },
  {
    domain: 'data.transportation.gov',
    organization: 'U.S. Department of Transportation',
    location: 'United States',
  },
  {
    domain: 'data.bts.gov',
    organization: 'Bureau of Transportation Statistics',
    location: 'United States',
  },
  // Canada
  {
    domain: 'data.edmonton.ca',
    organization: 'City of Edmonton',
    location: 'Edmonton, Alberta (AB), Canada',
  },
  {
    domain: 'data.calgary.ca',
    organization: 'City of Calgary',
    location: 'Calgary, Alberta (AB), Canada',
  },
  {
    domain: 'gnb.socrata.com',
    organization: 'Government of New Brunswick',
    location: 'New Brunswick (NB), Canada',
  },
  {
    domain: 'data.novascotia.ca',
    organization: 'Province of Nova Scotia',
    location: 'Nova Scotia (NS), Canada',
  },
  {
    domain: 'data.winnipeg.ca',
    organization: 'City of Winnipeg',
    location: 'Winnipeg, Manitoba (MB), Canada',
  },
  // International (US catalog)
  {
    domain: 'www.datos.gov.co',
    organization: 'Government of Colombia (Datos Abiertos)',
    location: 'Colombia',
  },
  {
    domain: 'www.data.act.gov.au',
    organization: 'Australian Capital Territory',
    location: 'Australian Capital Territory (ACT), Australia',
  },
  // Europe (EU catalog)
  {
    domain: 'www.dati.lombardia.it',
    organization: 'Regione Lombardia',
    location: 'Lombardy, Italy (Italia)',
    catalog: 'eu',
  },
  {
    domain: 'hub.dati.lombardia.it',
    organization: 'Regione Lombardia (Open Data Hub)',
    location: 'Lombardy, Italy (Italia)',
    catalog: 'eu',
  },
  {
    domain: 'analisi.transparenciacatalunya.cat',
    organization: 'Generalitat de Catalunya',
    location: 'Catalonia, Spain (España)',
    catalog: 'eu',
  },
  {
    domain: 'www.dati.friuliveneziagiulia.it',
    organization: 'Regione Autonoma Friuli Venezia Giulia',
    location: 'Friuli Venezia Giulia, Italy (Italia)',
    catalog: 'eu',
  },
  {
    domain: 'cohesiondata.ec.europa.eu',
    organization: 'European Commission (Cohesion Open Data)',
    location: 'European Union (EU)',
    catalog: 'eu',
  },
  {
    domain: 'opendata.camden.gov.uk',
    organization: 'London Borough of Camden',
    location: 'Camden, London, England, United Kingdom (UK)',
    catalog: 'eu',
  },
  {
    domain: 'opendata.rdw.nl',
    organization: 'RDW (Netherlands Vehicle Authority)',
    location: 'Netherlands (Nederland)',
    catalog: 'eu',
  },
  {
    domain: 'data.cdp.net',
    organization: 'CDP (Carbon Disclosure Project)',
    location: 'Global',
    catalog: 'eu',
  },
];

/** Number of curated portals in {@link KNOWN_PORTALS}. */
export const KNOWN_PORTAL_COUNT = KNOWN_PORTALS.length;
