const Database = require('better-sqlite3');
const config = require('./config');

// Local SQLite today. When DATABASE_URL is set later, swap the client here and
// keep the exported helpers stable for engine/server.
const db = new Database(config.databasePath);

const METRIC_COLUMNS = new Set([
  'uef', 'seer2', 'eer2', 'hspf2', 'ceer', 'imef', 'efficiency'
]);
const PRICE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const PROGRAM_FIELDS = `program_id, zip_code, category, income_cap, amount, source_url, verified_at,
  program_name, provider, benefit_type, benefit_json, geography_json, eligibility_json, valid_from, valid_to`;

function normalizeIdentity(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function hasApprovedRetailUrl(store, value) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol)) return false;
    const domains = {
      home_depot: ['homedepot.com'],
      lowes: ['lowes.com']
    }[store] || [];
    return url.pathname.replace(/\//g, '').length >= 3
      && domains.some(domain => url.hostname === domain || url.hostname.endsWith(`.${domain}`));
  } catch {
    return false;
  }
}

function isVerifiedCurrentPrice(row, brand, modelNumber) {
  const checkedAt = Date.parse(row.fetched_at || '');
  const age = Date.now() - checkedAt;
  const model = normalizeIdentity(modelNumber);
  const title = normalizeIdentity(row.product_name);
  const brandKey = normalizeIdentity(brand);
  const urlKey = normalizeIdentity(decodeURIComponent(String(row.url || '')));
  const modelOk = model.length >= 5 && (title.includes(model) || urlKey.includes(model));
  const brandOk = brandKey.length > 0 && (title.includes(brandKey) || urlKey.includes(brandKey));
  return Number(row.price) >= 5
    && Number(row.match_score) === 100
    && modelOk
    && brandOk
    && hasApprovedRetailUrl(row.store, row.url)
    && Number.isFinite(checkedAt)
    && age >= 0
    && age <= PRICE_MAX_AGE_MS;
}

function expandAttrsJson(modelId, attrsJson, attributeNames = null) {
  let attrs;
  try {
    attrs = JSON.parse(attrsJson || '{}');
  } catch {
    attrs = {};
  }
  if (!attrs || typeof attrs !== 'object') return [];

  const wanted = attributeNames ? new Set(attributeNames.map(n => String(n).toLowerCase())) : null;
  const rows = [];
  for (const [name, value] of Object.entries(attrs)) {
    if (wanted && !wanted.has(name)) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item === null || item === undefined || item === '') continue;
        rows.push({ model_id: modelId, attribute_name: name, attribute_value: String(item) });
      }
    } else if (value !== null && value !== undefined && value !== '') {
      rows.push({ model_id: modelId, attribute_name: name, attribute_value: String(value) });
    }
  }
  return rows;
}

function findAppliance(modelId) {
  const key = String(modelId).trim();
  if (!key) return null;

  let appliance = db.prepare(
    `SELECT model_id, category, brand, attrs_json
     FROM appliances
     WHERE LOWER(model_id) = LOWER(?)`
  ).get(key);

  if (appliance) return appliance;

  const byModelNumber = db.prepare(
    `SELECT model_id, category, brand, attrs_json
     FROM appliances
     WHERE LOWER(model_number) = LOWER(?)
     LIMIT 1`
  ).get(key);

  if (byModelNumber) return byModelNumber;

  return db.prepare(
    `SELECT model_id, category, brand, attrs_json
     FROM appliances
     WHERE LOWER(energystar_id) = LOWER(?)
     LIMIT 1`
  ).get(key) || null;
}

function getCandidateFacts(modelId, zipCode) {
  const appliance = findAppliance(modelId);
  if (!appliance) return null;

  const attributes = expandAttrsJson(appliance.model_id, appliance.attrs_json);
  const categoryAliases = categoryAliasesFor(appliance.category, attributes);
  const placeholders = categoryAliases.map(() => '?').join(', ');
  const candidateRebates = db.prepare(
    `SELECT ${PROGRAM_FIELDS}
     FROM rebates
     WHERE ? LIKE REPLACE(CAST(zip_code AS TEXT), '*', '%') AND category IN (${placeholders})`
  ).all(String(zipCode), ...categoryAliases);

  const requirements = getRequirementsForPrograms(candidateRebates.map(r => r.program_id));
  return {
    appliance: {
      model_id: appliance.model_id,
      category: appliance.category,
      brand: appliance.brand
    },
    attributes,
    candidateRebates,
    requirements
  };
}

function getRequirementsForPrograms(programIds) {
  if (!programIds || programIds.length === 0) return [];
  const placeholders = programIds.map(() => '?').join(', ');
  return db.prepare(
    `SELECT program_id, scope, attribute_name, operator, attribute_value, condition_json
     FROM rebate_requirements
     WHERE program_id IN (${placeholders})`
  ).all(...programIds);
}

function getProgramsForZip(zipCode, category = null) {
  if (category) {
    return db.prepare(
      `SELECT ${PROGRAM_FIELDS}
       FROM rebates
       WHERE ? LIKE REPLACE(CAST(zip_code AS TEXT), '*', '%') AND LOWER(category) = LOWER(?)`
    ).all(String(zipCode), String(category));
  }
  return db.prepare(
    `SELECT ${PROGRAM_FIELDS}
     FROM rebates
     WHERE ? LIKE REPLACE(CAST(zip_code AS TEXT), '*', '%')
     ORDER BY category, program_id`
  ).all(String(zipCode));
}

function categoriesMatchingRebate(rebateCategory) {
  const cat = String(rebateCategory || '').toLowerCase();
  if (cat === 'heat_pump') return ['heat_pump'];
  if (cat === 'water_heater') return ['water_heater'];
  if (cat === 'induction_stove') return ['induction_stove', 'electric_cooking'];
  if (cat === 'clothes_dryer') return ['clothes_dryer'];
  return [cat];
}

function safeAttrName(name) {
  const attr = String(name || '').toLowerCase();
  if (!/^[a-z][a-z0-9_]*$/.test(attr)) {
    throw new Error(`Unsupported attribute name: ${name}`);
  }
  return attr;
}

function appendRequirementFilters(sql, params, requirements) {
  for (const req of requirements || []) {
    const attr = safeAttrName(req.attribute_name);
    const value = String(req.attribute_value).toLowerCase();
    if (req.operator === 'gte') {
      if (METRIC_COLUMNS.has(attr)) {
        sql += ` AND a.${attr} IS NOT NULL AND a.${attr} >= CAST(? AS REAL)`;
        params.push(value);
      } else {
        sql += ` AND CAST(json_extract(a.attrs_json, '$.${attr}') AS REAL) >= CAST(? AS REAL)`;
        params.push(value);
      }
    } else if (req.operator === 'eq') {
      if (attr === 'vent') {
        sql += ` AND ('|' || COALESCE(a.vent, '') || '|') LIKE ?`;
        params.push(`%|${value}|%`);
      } else if (attr === 'cooking_top_technology') {
        sql += ` AND LOWER(COALESCE(a.cooking_top_technology, '')) LIKE ?`;
        params.push(`%${value}%`);
      } else if (METRIC_COLUMNS.has(attr)) {
        sql += ` AND CAST(a.${attr} AS TEXT) = ?`;
        params.push(value);
      } else {
        sql += ` AND LOWER(CAST(json_extract(a.attrs_json, '$.${attr}') AS TEXT)) = ?`;
        params.push(value);
      }
    }
  }
  return sql;
}

function buildAppliancePoolQuery(program, requirements, options = {}) {
  const brand = options.brand ? String(options.brand).trim().toLowerCase() : null;
  const categories = categoriesMatchingRebate(program.category);
  const catPlaceholders = categories.map(() => '?').join(', ');
  const params = [...categories];

  let sql = `
    SELECT a.model_id, a.category, a.brand, a.model_number,
           CASE WHEN EXISTS (
             SELECT 1 FROM retail_listings r
             WHERE r.model_id = a.model_id AND r.price IS NOT NULL
           ) THEN 1 ELSE 0 END AS has_retail
    FROM appliances a
    WHERE a.category IN (${catPlaceholders})
  `;

  if (options.seedOnly) {
    sql += ` AND a.model_id NOT LIKE 'es-%'`;
  } else if (options.esOnly) {
    sql += ` AND a.model_id LIKE 'es-%'`;
  }

  if (brand) {
    sql += ' AND LOWER(a.brand) = ?';
    params.push(brand);
  }

  if (program.category === 'induction_stove') {
    sql += `
      AND (
        a.category = 'induction_stove'
        OR LOWER(COALESCE(a.cooking_top_technology, '')) LIKE '%induction%'
      )
    `;
  }

  sql = appendRequirementFilters(sql, params, requirements);
  // Prefer buyable/exact major-brand SKUs over alphabetical obscure partners.
  sql += `
    ORDER BY has_retail DESC,
      CASE WHEN COALESCE(a.model_number, '') LIKE '%*%' THEN 1 ELSE 0 END,
      CASE
        WHEN LOWER(a.brand) IN (
          'rheem', 'ruud', 'a. o. smith', 'bradford white', 'ge', 'ge profile',
          'bosch', 'carrier', 'lg', 'american', 'state', 'richmond', 'rinnai',
          'friedrich', 'lochinvar', 'noritz', 'midea'
        ) THEN 0
        ELSE 1
      END,
      a.brand COLLATE NOCASE,
      a.model_id
    LIMIT ?
  `;
  params.push(options.limit);
  return { sql, params };
}

function getEnergyStarAppliancesForProgram(program, requirements, options = {}) {
  const limit = options.limit;
  if (limit <= 0) return [];

  const query = buildAppliancePoolQuery(program, requirements, {
    ...options,
    limit,
    esOnly: true
  });
  return db.prepare(query.sql).all(...query.params);
}

/**
 * Pull a bounded appliance pool that could satisfy a program's requirements.
 * Seed models are preferred; ENERGY STAR fills the remainder of the limit.
 */
function getAppliancesForProgram(program, requirements, options = {}) {
  const limit = Math.max(1, Math.min(Number(options.limit) || 25, 100));

  const seedQuery = buildAppliancePoolQuery(program, requirements, {
    ...options,
    limit,
    seedOnly: true
  });
  const seed = dedupeApplianceCandidates(db.prepare(seedQuery.sql).all(...seedQuery.params));
  if (seed.length >= limit) return seed.slice(0, limit);

  const remaining = limit - seed.length;
  // Over-fetch ES rows, then diversify so one alphabetically-first brand
  // (e.g. 1HVAC / ACIQ) cannot dominate the consumer-facing list.
  const poolSize = Math.min(Math.max(remaining * 8, 40), 200);
  const esRows = getEnergyStarAppliancesForProgram(program, requirements, {
    ...options,
    limit: poolSize
  });
  const seedModels = new Set(
    seed.map(row => normalizeIdentity(row.model_number)).filter(Boolean)
  );
  const esFiltered = esRows.filter(row => {
    const key = normalizeIdentity(row.model_number);
    return !key || !seedModels.has(key);
  });
  const picked = rankAndDiversifyAppliances(esFiltered, remaining);
  return seed.concat(picked);
}

function getAttributesForModels(modelIds, attributeNames = null) {
  if (!modelIds || modelIds.length === 0) return [];
  const placeholders = modelIds.map(() => '?').join(', ');
  const rows = db.prepare(
    `SELECT model_id, attrs_json
     FROM appliances
     WHERE model_id IN (${placeholders})`
  ).all(...modelIds);

  const out = [];
  for (const row of rows) {
    out.push(...expandAttrsJson(row.model_id, row.attrs_json, attributeNames));
  }
  return out;
}

function getRetailListings(modelIds) {
  if (!modelIds || modelIds.length === 0) return [];
  try {
    const placeholders = modelIds.map(() => '?').join(', ');
    return db.prepare(
      `SELECT model_id, store, product_name, price, currency, url, model_number, fetched_at, match_score
       FROM retail_listings
       WHERE model_id IN (${placeholders})
       ORDER BY store`
    ).all(...modelIds);
  } catch (err) {
    if (String(err.message || '').includes('no such table')) return [];
    throw err;
  }
}

const MAJOR_CONSUMER_BRANDS = new Set([
  'rheem', 'ruud', 'a. o. smith', 'ao smith', 'aosmith', 'bradford white',
  'ge', 'ge profile', 'ge appliances', 'bosch', 'carrier', 'lg', 'american',
  'state', 'richmond', 'rinnai', 'whirlpool', 'kenmore', 'friedrich',
  'lochinvar', 'noritz', 'midea', 'samsung'
]);

function isGenericModelName(name, modelNumber = '') {
  const n = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  if (!n || n.length < 8) return true;
  if (modelNumber && normalizeIdentity(name) === normalizeIdentity(modelNumber)) return true;
  return [
    'heat pump',
    'heat pump water heater',
    'water heater',
    'hybrid water heater',
    'electric water heater',
    'gas water heater',
    'aciq',
    'aciq series',
    'series'
  ].includes(n);
}

function categoryProductLabel(category) {
  const cat = String(category || '').toLowerCase();
  if (cat === 'water_heater') return 'heat pump water heater';
  if (cat === 'heat_pump') return 'heat pump';
  if (cat === 'induction_stove' || cat === 'electric_cooking') return 'induction range / cooktop';
  if (cat === 'clothes_dryer') return 'electric clothes dryer';
  return cat.replace(/_/g, ' ') || 'appliance';
}

function consumerBrand(brand, modelNumber) {
  const raw = String(brand || '').trim();
  const model = String(modelNumber || '').toLowerCase();
  // ENERGY STAR lists some ACIQ units under partner "1HVAC".
  if (/^1hvac$/i.test(raw) && model.includes('aciq')) return 'ACIQ';
  if (/^aciq$/i.test(raw)) return 'ACIQ';
  return prettyBrand(raw);
}

function prettyModelNumber(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  return raw
    .split(/\s+/)
    .map(part => part.replace(/[a-z]+/gi, chunk => chunk.toUpperCase()))
    .join(' ');
}

function buildDisplayName(appliance, attrsByName, retailRows) {
  const catalog = (retailRows || []).find(r => r.store === 'catalog' && r.product_name);
  if (catalog) return prettyLabel(catalog.product_name);

  const storeName = (retailRows || [])
    .filter(r => r.product_name && r.store !== 'catalog')
    .sort((a, b) => Number(b.match_score || 0) - Number(a.match_score || 0))[0];
  if (storeName && Number(storeName.match_score || 0) >= 5) {
    const title = prettyLabel(storeName.product_name);
    const modelNumber = prettyModelNumber(attrsByName.model_number || appliance.model_number);
    if (modelNumber && !normalizeIdentity(title).includes(normalizeIdentity(modelNumber))) {
      return `${title} · Model ${modelNumber}`;
    }
    return title;
  }

  const modelNumber = prettyModelNumber(attrsByName.model_number || appliance.model_number);
  const brand = consumerBrand(appliance.brand, modelNumber || attrsByName.model_number);
  const rawName = attrsByName.model_name || '';

  if (!isGenericModelName(rawName, modelNumber || attrsByName.model_number)) {
    let title = prettyLabel(rawName);
    const brandToken = String(brand || '').toLowerCase().split(/\s+/)[0];
    if (brand && brandToken && !title.toLowerCase().includes(brandToken)) {
      title = `${brand} ${title}`;
    }
    if (modelNumber && !normalizeIdentity(title).includes(normalizeIdentity(modelNumber))) {
      return `${title} · Model ${modelNumber}`;
    }
    return title;
  }

  const gallons = Number(attrsByName.storage_volume);
  const size = Number.isFinite(gallons) && gallons > 0
    ? `${Math.round(gallons)}-gal `
    : '';
  const product = `${size}${categoryProductLabel(appliance.category)}`.trim();
  const parts = [];
  if (brand) parts.push(brand);
  if (product) parts.push(product);
  if (modelNumber) parts.push(`Model ${modelNumber}`);
  return parts.join(' · ')
    || modelNumber
    || brand
    || appliance.model_id;
}

function prettyBrand(value) {
  const raw = String(value || '').replace(/[_-]+/g, ' ').trim();
  const specials = {
    ge: 'GE',
    lg: 'LG',
    aosmith: 'A. O. Smith',
    'ao smith': 'A. O. Smith',
    'a. o. smith': 'A. O. Smith',
    rheem: 'Rheem',
    ruud: 'Ruud',
    bosch: 'Bosch',
    carrier: 'Carrier',
    friedrich: 'Friedrich',
    'bradford white': 'Bradford White',
    'ge profile': 'GE Profile',
    aciq: 'ACIQ',
    '1hvac': '1HVAC'
  };
  return specials[raw.toLowerCase()] || prettyLabel(raw);
}

function prettyLabel(value) {
  return String(value || '')
    .replace(/[_-]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map(part => {
      const low = part.toLowerCase();
      if (['ge', 'lg', 'btu', 'uef', 'hp', 'ids', 'aciq'].includes(low)) return low.toUpperCase();
      if (low === 'a.' || low === 'o.') return low.toUpperCase();
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(' ');
}

function brandPriority(brand) {
  const key = String(brand || '').toLowerCase().trim();
  if (MAJOR_CONSUMER_BRANDS.has(key)) return 0;
  if (key === '1hvac' || key === 'aciq') return 2;
  return 1;
}

function sortApplianceCandidates(rows) {
  return [...(rows || [])].sort((a, b) => {
    const aRetail = Number(a.has_retail || 0);
    const bRetail = Number(b.has_retail || 0);
    if (bRetail !== aRetail) return bRetail - aRetail;
    const aMajor = brandPriority(a.brand);
    const bMajor = brandPriority(b.brand);
    if (aMajor !== bMajor) return aMajor - bMajor;
    const aWild = String(a.model_number || '').includes('*') ? 1 : 0;
    const bWild = String(b.model_number || '').includes('*') ? 1 : 0;
    if (aWild !== bWild) return aWild - bWild;
    const brandCmp = String(a.brand || '').localeCompare(String(b.brand || ''), undefined, {
      sensitivity: 'base'
    });
    if (brandCmp) return brandCmp;
    return String(a.model_id || '').localeCompare(String(b.model_id || ''));
  });
}

function dedupeApplianceCandidates(rows) {
  const seen = new Set();
  const out = [];
  for (const row of rows || []) {
    const modelKey = normalizeIdentity(row.model_number);
    const key = modelKey || String(row.model_id || '').toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  return out;
}

function diversifyApplianceCandidates(rows, limit) {
  const byBrand = new Map();
  for (const row of rows) {
    const key = String(row.brand || 'unknown').toLowerCase();
    if (!byBrand.has(key)) byBrand.set(key, []);
    byBrand.get(key).push(row);
  }

  const out = [];
  let round = 0;
  while (out.length < limit) {
    let added = false;
    for (const list of byBrand.values()) {
      if (round < list.length) {
        out.push(list[round]);
        added = true;
        if (out.length >= limit) break;
      }
    }
    if (!added) break;
    round += 1;
  }
  return out;
}

/**
 * Keep discovery lists useful: prefer priced/major-brand models and avoid
 * dumping one obscure brand alphabetically.
 */
function rankAndDiversifyAppliances(rows, limit) {
  const deduped = dedupeApplianceCandidates(sortApplianceCandidates(rows));
  const preferred = deduped.filter(row => brandPriority(row.brand) < 2);
  const niche = deduped.filter(row => brandPriority(row.brand) >= 2);

  const out = diversifyApplianceCandidates(preferred, limit);
  if (out.length < limit) {
    out.push(...diversifyApplianceCandidates(niche, limit - out.length));
  }
  return out;
}

function getApplianceSummaries(modelIds) {
  if (!modelIds || modelIds.length === 0) return [];
  const placeholders = modelIds.map(() => '?').join(', ');
  const appliances = db.prepare(
    `SELECT model_id, category, brand, model_number, attrs_json
     FROM appliances
     WHERE model_id IN (${placeholders})`
  ).all(...modelIds);

  const highlightNames = [
    'model_number', 'model_name', 'ahri_reference_number',
    'uef', 'seer2', 'efficiency', 'vent', 'storage_volume',
    'draw_pattern', 'fhr_rating', 'cooking_top_technology', 'imef', 'ceer'
  ];
  const retail = getRetailListings(modelIds);
  const retailByModel = new Map();
  for (const row of retail) {
    if (!retailByModel.has(row.model_id)) retailByModel.set(row.model_id, []);
    retailByModel.get(row.model_id).push(row);
  }

  const byModel = new Map(appliances.map(a => [a.model_id, {
    model_id: a.model_id,
    category: a.category,
    brand: a.brand,
    model_number: a.model_number || null,
    model_name: null,
    display_name: null,
    sources: [],
    prices: [],
    highlights: {}
  }]));

  let sourceRows = [];
  try {
    sourceRows = db.prepare(
      `SELECT model_id, source_name, source_url, verified_at
       FROM appliance_sources
       WHERE model_id IN (${placeholders})
       ORDER BY verified_at DESC`
    ).all(...modelIds);
  } catch (err) {
    if (!String(err.message || '').includes('no such table')) throw err;
  }
  for (const source of sourceRows) {
    const row = byModel.get(source.model_id);
    if (row && /^https?:\/\//i.test(source.source_url || '')) {
      row.sources.push({
        source_name: source.source_name,
        source_url: source.source_url,
        verified_at: source.verified_at || null
      });
    }
  }

  const highlightSet = new Set(highlightNames);
  const attrsByModel = new Map();

  for (const appliance of appliances) {
    const attrs = expandAttrsJson(appliance.model_id, appliance.attrs_json, highlightNames);
    const row = byModel.get(appliance.model_id);
    if (!row) continue;
    if (!attrsByModel.has(appliance.model_id)) attrsByModel.set(appliance.model_id, {});

    for (const attr of attrs) {
      attrsByModel.get(attr.model_id)[attr.attribute_name] = attr.attribute_value;
      if (attr.attribute_name === 'model_number') row.model_number = attr.attribute_value;
      if (attr.attribute_name === 'model_name') row.model_name = attr.attribute_value;
      if (highlightSet.has(attr.attribute_name)
          && attr.attribute_name !== 'model_number'
          && attr.attribute_name !== 'model_name') {
        if (!row.highlights[attr.attribute_name]) {
          row.highlights[attr.attribute_name] = attr.attribute_value;
        } else if (!String(row.highlights[attr.attribute_name]).split('|').includes(attr.attribute_value)) {
          row.highlights[attr.attribute_name] += `|${attr.attribute_value}`;
        }
      }
    }
  }

  for (const [modelId, row] of byModel.entries()) {
    const retailRows = retailByModel.get(modelId) || [];
    row.display_name = buildDisplayName(row, attrsByModel.get(modelId) || {}, retailRows);
    row.prices = retailRows
      .filter(r => isVerifiedCurrentPrice(r, row.brand, row.model_number))
      .map(r => ({
        store: r.store,
        store_label: r.store === 'home_depot' ? 'Home Depot' : (r.store === 'lowes' ? "Lowe's" : r.store),
        product_name: r.product_name,
        price: Number(r.price),
        currency: r.currency || 'USD',
        fetched_at: r.fetched_at || null,
        url: r.url || null
      }));
    row.buy_links = buildBuySearchLinks(row.brand, row.model_number || attrsByModel.get(modelId)?.model_number);
  }

  return modelIds.map(id => byModel.get(id)).filter(Boolean);
}

/** Fallback retailer search links when no verified in-stock price is stored. */
function buildBuySearchLinks(brand, modelNumber) {
  const query = [brand, modelNumber].filter(Boolean).join(' ').trim();
  if (!query) return [];
  const q = encodeURIComponent(query);
  return [
    {
      store: 'home_depot',
      store_label: 'Search Home Depot',
      url: `https://www.homedepot.com/s/${q}`
    },
    {
      store: 'lowes',
      store_label: "Search Lowe's",
      url: `https://www.lowes.com/search?searchTerm=${q}`
    },
    {
      store: 'bing_shopping',
      store_label: 'Search Bing Shopping',
      url: `https://www.bing.com/shop?q=${q}`
    }
  ];
}

/**
 * Bundle programs (+ optional appliance pools) for reverse Epilog evaluation.
 * Pass includeAppliances:false for a fast rebate list; pass programId to load
 * one program's candidate appliances on demand.
 */
function getDiscoveryCandidates(zipCode, options = {}) {
  let programs = getProgramsForZip(zipCode, options.category || null);
  if (options.programId) {
    const wanted = String(options.programId).trim().toLowerCase();
    programs = programs.filter(p => String(p.program_id).toLowerCase() === wanted);
  }

  const requirements = getRequirementsForPrograms(programs.map(p => p.program_id));
  const reqsByProgram = new Map();
  for (const req of requirements) {
    if (!reqsByProgram.has(req.program_id)) reqsByProgram.set(req.program_id, []);
    reqsByProgram.get(req.program_id).push(req);
  }

  const limit = Math.max(1, Math.min(Number(options.limit) || 25, 100));
  // Rebate list is programs-only; load appliances when a programId is requested
  // or the caller explicitly opts in.
  const includeAppliances = Boolean(options.programId) || options.includeAppliances === true;
  const appliancesByProgram = {};
  const applianceMap = new Map();

  if (includeAppliances) {
    for (const program of programs) {
      const pool = getAppliancesForProgram(
        program,
        reqsByProgram.get(program.program_id) || [],
        { limit, brand: options.brand }
      );
      appliancesByProgram[program.program_id] = pool.map(a => a.model_id);
      for (const appliance of pool) {
        applianceMap.set(appliance.model_id, appliance);
      }
    }
  }

  const appliances = [...applianceMap.values()];
  const neededAttrs = new Set([
    'model_number',
    'model_name',
    'energystar_id',
    'uef',
    'seer2',
    'efficiency',
    'vent',
    'storage_volume',
    'draw_pattern',
    'fhr_rating',
    'cooking_top_technology',
    'imef',
    'ceer'
  ]);
  for (const req of requirements) {
    neededAttrs.add(String(req.attribute_name).toLowerCase());
  }

  const attributes = getAttributesForModels(
    appliances.map(a => a.model_id),
    [...neededAttrs]
  );

  return {
    programs,
    requirements,
    appliances,
    attributes,
    appliancesByProgram,
    limit
  };
}

function getProgramById(programId) {
  const key = String(programId || '').trim().toLowerCase();
  if (!key) return null;
  return db.prepare(
    `SELECT ${PROGRAM_FIELDS}
     FROM rebates
     WHERE LOWER(program_id) = ?`
  ).get(key) || null;
}

function categoryAliasesFor(category, attributes = []) {
  const cat = String(category).toLowerCase();
  const aliases = new Set([cat]);

  if (cat.includes('heat_pump') && !cat.includes('water')) {
    aliases.add('heat_pump');
  }
  if (cat.includes('water_heater')) {
    aliases.add('water_heater');
  }
  if (cat.includes('induction')) {
    aliases.add('induction_stove');
  }
  if (cat.includes('electric_cooking')) {
    aliases.add('electric_cooking');
    const isInduction = attributes.some(
      a => a.attribute_name === 'cooking_top_technology'
        && String(a.attribute_value).toLowerCase().includes('induction')
    );
    if (isInduction) aliases.add('induction_stove');
  }
  if (cat.includes('room_air_conditioner')) {
    aliases.add('room_air_conditioner');
  }
  if (cat.includes('clothes_washer')) {
    aliases.add('clothes_washer');
  }
  if (cat.includes('clothes_dryer')) {
    aliases.add('clothes_dryer');
  }
  if (cat.includes('dishwasher')) {
    aliases.add('dishwasher');
  }
  if (cat.includes('refrigerator')) {
    aliases.add('refrigerator');
  }

  return [...aliases];
}

module.exports = {
  getCandidateFacts,
  findAppliance,
  getDiscoveryCandidates,
  getProgramById,
  getApplianceSummaries,
  getRetailListings,
  getRequirementsForPrograms
};
