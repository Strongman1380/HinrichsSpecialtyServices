export default {
  plugins: {
    autoprefixer: {},
    cssnano: {
      options: {
        discardComments: {
          removeAll: true
        }
      }
    }
  }
}
