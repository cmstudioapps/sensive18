const moderador = require('./index.js');

function imprimirResultadoComparacao(titulo, resultado) {
    console.log(`\n--- ${titulo} ---`);
    console.log('isMatch:      ', resultado.isMatch);
    console.log('similarity:   ', resultado.similarity);
    console.log('reason:       ', resultado.reason);
    console.log('comparedWith: ', resultado.comparedWith);
    console.log('stage:        ', resultado.stage);
    console.log('imageType:    ', resultado.imageType);
}

async function testarComparacaoFacial() {
    const [fotoCadastro, fotoAtual, fotoOutraPessoa, fotoDesenhoOuAnime] = process.argv.slice(2);

    if (!fotoCadastro || !fotoAtual) {
        console.log('Uso:');
        console.log('  node test_face_verify.js foto-cadastro.jpg foto-atual.jpg [foto-outra-pessoa.jpg] [desenho-ou-anime.png]');
        console.log('');
        console.log('  foto-cadastro.jpg:       foto usada para cadastrar o rosto.');
        console.log('  foto-atual.jpg:          foto da mesma pessoa, usada para tentar o "desbloqueio".');
        console.log('  foto-outra-pessoa.jpg:   opcional. Foto de outra pessoa — espera isMatch: false.');
        console.log('  desenho-ou-anime.png:    opcional. Imagem de desenho/anime com rosto — espera reprovação (not-real-photo).');
        return;
    }

    try {
        console.log('=== 1. Comparação direta: imagem contra imagem ===');
        const comparacaoDireta = await moderador.compararRosto(fotoAtual, fotoCadastro);
        imprimirResultadoComparacao('Imagem x Imagem', comparacaoDireta);

        console.log('\n=== 2. Cadastro + comparação contra o template ===');
        const cadastro = await moderador.cadastrarRosto(fotoCadastro);
        if (!cadastro.success) {
            console.log('Falha ao cadastrar o rosto:', cadastro);
            return;
        }
        console.log(`Cadastro OK. templateVersion: ${cadastro.templateVersion}, descriptorSize: ${cadastro.descriptorSize}, samples: ${cadastro.samples}`);

        const comparacaoTemplate = await moderador.compararRosto(fotoAtual, cadastro.template);
        imprimirResultadoComparacao('Imagem x Template', comparacaoTemplate);

        if (fotoOutraPessoa) {
            console.log('\n=== 3. Comparação com foto de outra pessoa (esperado: isMatch false) ===');
            const comparacaoOutraPessoa = await moderador.compararRosto(fotoOutraPessoa, cadastro.template);
            imprimirResultadoComparacao('Outra Pessoa x Template', comparacaoOutraPessoa);
        }

        if (fotoDesenhoOuAnime) {
            console.log('\n=== 4. Desenho/anime (esperado: reprovação com reason "not-real-photo") ===');
            const cadastroDesenho = await moderador.cadastrarRosto(fotoDesenhoOuAnime);
            console.log('Cadastro com desenho/anime:', cadastroDesenho);

            const comparacaoDesenho = await moderador.compararRosto(fotoDesenhoOuAnime, cadastro.template);
            imprimirResultadoComparacao('Desenho/Anime x Template', comparacaoDesenho);
        }
    } catch (e) {
        console.error('Falha no teste:', e);
    }
}

testarComparacaoFacial();
