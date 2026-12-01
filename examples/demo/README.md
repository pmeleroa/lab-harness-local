# tienda-demo

Carrito de la compra de juguete para probar el harness: leerlo, buscar en él y cambiarlo.

- `src/pricing.ts`: precios e impuestos.
- `src/cart.ts`: el carrito y el total del pedido.
- `test/pricing.test.ts`: pruebas de `pricing.ts`.
- `package.json`: `vitest` como dependencia de desarrollo y un script `test`. Instala las dependencias antes de arrancar el harness (`npm install`, fuera de él): dentro, los tests corren en el sandbox sin red. La demo del sandbox le añade un script `build` que lee una credencial de mentira, escribe fuera del workspace y hace una petición (ver «Comandos y sandbox» en el README del repositorio); `git checkout examples/demo/package.json` lo quita.
- `.harness/settings.json`: reglas de permisos del demo. Deniegan leer y editar cualquier `.env*` y editar la propia configuración, para que el agente no pueda ampliarse los permisos en el siguiente run. No hay ningún `deny` implícito: lo que no esté aquí no se deniega.
