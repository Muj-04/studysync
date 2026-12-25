// A small stand-in for a Supabase client that talks to the migrated test
// database (PGlite) as a given role. Enough for the server routes that use the
// service-role client: rpc(), from().select().eq() (a list, or one row with
// maybeSingle()) and from().update().eq(). Results have the same
// { data, error } shape.
function supabaseOver(db, { role = 'service_role', userId = null } = {}) {
  const as = async (fn) => {
    try {
      const data = await db.transaction(async (tx) => {
        await tx.query(`SELECT set_config('request.jwt.claims', $1, true)`,
          [JSON.stringify({ role, ...(userId ? { sub: userId } : {}) })]);
        await tx.query(`SET LOCAL ROLE ${role}`);
        return fn(tx);
      });
      return { data, error: null };
    } catch (error) {
      return { data: null, error: { message: error.message, code: error.code } };
    }
  };
  const ident = (name) => { if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`unsupported name ${name}`); return `"${name}"`; };

  function from(table) {
    const state = { columns: '*', filters: [], patch: null };
    const where = (offset = 0) => state.filters.length
      ? ' WHERE ' + state.filters.map(([column], i) => `${ident(column)} = $${i + 1 + offset}`).join(' AND ') : '';
    const builder = {
      select(columns = '*') { state.columns = columns === '*' ? '*' : columns.split(',').map((c) => ident(c.trim())).join(', '); return builder; },
      update(patch) { state.patch = patch; return builder; },
      eq(column, value) { state.filters.push([column, value]); return builder; },
      maybeSingle() {
        return as(async (tx) => {
          const { rows } = await tx.query(`SELECT ${state.columns} FROM public.${ident(table)}${where()}`, state.filters.map(([, v]) => v));
          if (rows.length > 1) throw new Error('more than one row');
          return rows[0] ?? null;
        });
      },
      // Awaited directly: `await admin.from(t).select(c).eq(...)` is a list of rows,
      // `await admin.from(t).update(x).eq(...)` an update.
      then(resolve, reject) {
        if (!state.patch) {
          return as(async (tx) => (await tx.query(`SELECT ${state.columns} FROM public.${ident(table)}${where()}`, state.filters.map(([, v]) => v))).rows).then(resolve, reject);
        }
        const keys = Object.keys(state.patch);
        const sql = `UPDATE public.${ident(table)} SET ${keys.map((k, i) => `${ident(k)} = $${i + 1}`).join(', ')}${where(keys.length)}`;
        return as((tx) => tx.query(sql, [...keys.map((k) => state.patch[k]), ...state.filters.map(([, v]) => v)]).then(() => null)).then(resolve, reject);
      },
    };
    return builder;
  }

  async function rpc(name, args = {}) {
    const keys = Object.keys(args);
    const kind = await db.query(
      `SELECT p.proretset AS setof, p.prorettype::regtype::text AS returns FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.proname = $1`, [name]);
    if (kind.rows.length !== 1) return { data: null, error: { message: `function ${name} not found or ambiguous` } };
    const call = `SELECT * FROM public.${ident(name)}(${keys.map((k, i) => `${ident(k)} => $${i + 1}`).join(', ')})`;
    return as(async (tx) => {
      const { rows } = await tx.query(call, keys.map((k) => args[k]));
      // SETOF a table type comes back as rows; SETOF a single value (jsonb, text) as a list of values.
      if (kind.rows[0].setof) return rows.map((row) => (Object.keys(row).length === 1 && name in row ? row[name] : row));
      if (kind.rows[0].returns === 'void') return null;
      return rows[0]?.[name] ?? null;
    });
  }

  return { from, rpc };
}

module.exports = { supabaseOver };
