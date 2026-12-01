/// <reference path="../pb_data/types.d.ts" />
/**
 * Intégrité et performances de la base.
 *
 * 1. Champ `client_ref` (recettes, dépenses) : identifiant unique généré par l'appareil. Une saisie
 *    renvoyée par la file hors-ligne après une réponse perdue n'est jamais enregistrée deux fois.
 * 2. Index UNIQUES sur les numéros de pièces (REC-, DEP-, TX-, TRF-, PV-) : l'ancienne propriété
 *    `unique: true` des définitions de champs est ignorée par PocketBase ≥ 0.23, aucun doublon
 *    n'était donc empêché. Si une base contient déjà des doublons, l'index est créé non unique
 *    (la migration ne doit jamais empêcher PocketBase de démarrer) et un avertissement est journalisé.
 * 3. Index de performance sur les colonnes filtrées ou triées par les tableaux de bord.
 */
const DEF = [
  { table: 'financial_entries', unique: ['entry_number'], plain: ['collected_at', 'status', 'category'], clientRef: true },
  { table: 'expenses', unique: ['expense_number'], plain: ['status', 'fund_account', 'expense_date'], clientRef: true },
  { table: 'fund_transactions', unique: ['transaction_number'], plain: ['fund_account', 'direction', 'created'] },
  { table: 'internal_transfers', unique: ['transfer_number'], plain: [] },
  { table: 'cash_closings', unique: ['pv_number'], plain: ['closing_date'] },
  { table: 'fund_allocations', unique: [], plain: ['financial_entry', 'fund_account'] },
  { table: 'attendance_sheets', unique: [], plain: ['service_date', 'status'] },
  { table: 'audit_logs', unique: [], plain: ['created', 'collection_name'] },
  { table: 'fixed_expense_occurrences', unique: [], plain: ['status', 'due_date'] },
];

function hasDuplicates(app, table, field) {
  const res = new DynamicModel({ c: 0 });
  app
    .db()
    .newQuery(
      `SELECT COUNT(*) AS c FROM (SELECT [[${field}]] FROM {{${table}}} WHERE [[${field}]] != '' GROUP BY [[${field}]] HAVING COUNT(*) > 1)`
    )
    .one(res);
  return res.c > 0;
}

function addIndex(collection, sql) {
  const name = sql.match(/INDEX `([^`]+)`/)[1];
  const kept = (collection.indexes || []).filter((i) => !i.includes('`' + name + '`'));
  kept.push(sql);
  collection.indexes = kept;
}

migrate((app) => {
  for (const d of DEF) {
    let col;
    try {
      col = app.findCollectionByNameOrId(d.table);
    } catch (_) {
      continue;
    }

    if (d.clientRef && !col.fields.getByName('client_ref')) {
      col.fields.add(new TextField({ name: 'client_ref', max: 64 }));
      app.save(col);
      col = app.findCollectionByNameOrId(d.table);
    }

    for (const f of d.unique) {
      if (!col.fields.getByName(f)) continue;
      const dup = hasDuplicates(app, d.table, f);
      if (dup) console.warn(`[migration] ${d.table}.${f} contient des doublons : index non unique créé.`);
      addIndex(col, `CREATE ${dup ? '' : 'UNIQUE '}INDEX \`idx_${d.table}_${f}\` ON \`${d.table}\` (\`${f}\`)`);
    }
    if (d.clientRef) {
      addIndex(col, `CREATE UNIQUE INDEX \`idx_${d.table}_client_ref\` ON \`${d.table}\` (\`client_ref\`) WHERE \`client_ref\` != ''`);
    }
    for (const f of d.plain) {
      if (f !== 'created' && !col.fields.getByName(f)) continue;
      addIndex(col, `CREATE INDEX \`idx_${d.table}_${f}\` ON \`${d.table}\` (\`${f}\`)`);
    }
    app.save(col);
  }
}, (app) => {
  for (const d of DEF) {
    let col;
    try {
      col = app.findCollectionByNameOrId(d.table);
    } catch (_) {
      continue;
    }
    col.indexes = (col.indexes || []).filter((i) => !i.includes(`\`idx_${d.table}_`));
    app.save(col);
  }
});
