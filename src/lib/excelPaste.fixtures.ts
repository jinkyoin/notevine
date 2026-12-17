// Clipboard HTML for tests. Written by hand after the structure of published Excel captures
// (ProgId/Generator meta, StartFragment around <col> and <tr>, &nbsp; in formatted empty cells);
// none of it was copied out of a real Excel.

/** `<tr>` rows wrapped the way desktop Excel wraps a copied range. */
export function excelHtml(rows: string): string {
  return `<html xmlns:v="urn:schemas-microsoft-com:vml"
xmlns:o="urn:schemas-microsoft-com:office:office"
xmlns:x="urn:schemas-microsoft-com:office:excel"
xmlns="http://www.w3.org/TR/REC-html40">

<head>
<meta http-equiv=Content-Type content="text/html; charset=utf-8">
<meta name=ProgId content=Excel.Sheet>
<meta name=Generator content="Microsoft Excel 15">
<style>
<!--table
	{mso-displayed-decimal-separator:"\\.";
	mso-displayed-thousand-separator:"\\,";}
br
	{mso-data-placement:same-cell;}
-->
</style>
</head>

<body link="#0563C1" vlink="#954F72">

<table border=0 cellpadding=0 cellspacing=0 width=144 style='border-collapse:
 collapse;width:108pt'>
<!--StartFragment-->
 <col width=72 span=2 style='width:54pt'>
${rows}
<!--EndFragment-->
</table>

</body>

</html>`;
}

export const WEB_TABLE = `<html><body><!--StartFragment--><table><tr><td>가</td><td>나</td></tr><tr><td>1</td><td>2</td></tr></table><!--EndFragment--></body></html>`;

/** Word declares Office namespaces too; its ProgId tells it apart. */
export const WORD_TABLE = `<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel"><head><meta name=ProgId content=Word.Document><meta name=Generator content="Microsoft Word 15"></head><body><table><tr><td>가</td><td>나</td></tr></table></body></html>`;
