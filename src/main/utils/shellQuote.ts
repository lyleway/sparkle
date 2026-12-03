// [INPUT] 无
// [OUTPUT] shellQuote
// [POS] POSIX sh 的单引号转义：任意字符（空格、引号、`$`、反引号、换行）都按字面量交给 shell，不会被拆词、展开或执行。

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}
