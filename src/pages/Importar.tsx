import { Link, useSearchParams } from 'react-router-dom';
import { Segmented } from '../components/ui';
import ImportarCuentas from './importar/ImportarCuentas';
import ImportarTarjeta from './importar/ImportarTarjeta';

type Kind = 'cuentas' | 'tarjeta';

/** Importar desde un CSV: movimientos de cuentas o compras con tarjeta (cada una con sus reglas). */
export default function Importar() {
  const [params, setParams] = useSearchParams();
  const kind: Kind = params.get('tipo') === 'tarjeta' ? 'tarjeta' : 'cuentas';

  return (
    <>
      <div className="mb-4 flex items-center gap-2">
        <Link to="/mas" aria-label="Volver" className="py-1 pr-2 text-xl text-slate-400">‹</Link>
        <h1 className="text-2xl font-semibold">Importar</h1>
      </div>
      <div className="mb-4">
        <Segmented<Kind>
          value={kind}
          onChange={(value) => setParams(value === 'tarjeta' ? { tipo: 'tarjeta' } : {}, { replace: true })}
          options={[{ value: 'cuentas', label: 'Movimientos' }, { value: 'tarjeta', label: 'Compras con tarjeta' }]}
        />
      </div>
      {/* key: al cambiar de pestaña se empieza de cero */}
      {kind === 'tarjeta' ? <ImportarTarjeta key="tarjeta" /> : <ImportarCuentas key="cuentas" />}
    </>
  );
}
