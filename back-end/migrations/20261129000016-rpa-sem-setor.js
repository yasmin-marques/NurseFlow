/**
 * RPA não possui setor fixo. Normaliza cadastros existentes para que o dado
 * persistido corresponda à regra atual e evita que consultas antigas tratem o
 * setor anterior como vínculo permanente.
 */
module.exports = {
  async up(db) {
    await db.collection('profissionaisDaSaude').updateMany(
      { tipoVinculo: 'rpa' },
      {
        $set: {
          setorId: null,
          subsetorId: null,
          updatedAt: new Date(),
        },
      },
    );
  },

  // Não é possível recuperar com segurança o setor anterior de cada RPA.
  async down() {},
};
