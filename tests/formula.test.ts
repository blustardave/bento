import { Doc, Book } from "../src/doc";
import { shiftFormula, offsetFormula } from "../src/formula";
import { eq, done } from "./assert";


const book = new Book("t", null);
const s1 = new Doc("t", null, book); book.sheets.push(s1); s1.sheetName = "Sheet1";
const s2 = new Doc("t", null, book); book.sheets.push(s2); s2.sheetName = "Data 2";
s1.load([
  ["Name", "Qty", "Price", "Date"],
  ["Apple", "5", "1.2", "2026-01-15"],
  ["Pear", "3", "0.8", "2026-02-10"],
  ["Plum", "8", "2.5", "2026-03-31"],
  ["Apple", "2", "1.3", "2026-04-01"],
]);
s2.load([["10", "x"], ["20", "y"], ["30", "z"]]);
book.names.set("QTY", { name: "Qty", ref: "Sheet1!$B$2:$B$5" });

// Put a formula in a scratch cell and read it back.
let row = 20;
const f = (src: string, doc = s1) => { const r = row++; doc.setCells([{ r, c: 6, v: src }]); return doc.display(r, 6); };

eq(f("=SUM('Data 2'!A1:A3)"), "60", "cross-sheet range");
eq(f("='Data 2'!B2"), "y", "cross-sheet cell");
eq(f("=SUM(Qty)"), "18", "named range");
eq(f("=SUMIF(A2:A5,\"Apple\",B2:B5)"), "7", "SUMIF");
eq(f("=SUMIFS(B2:B5,A2:A5,\"Apple\",C2:C5,\">1.25\")"), "2", "SUMIFS");
eq(f("=COUNTIF(B2:B5,\">=3\")"), "3", "COUNTIF");
eq(f("=COUNTIFS(A2:A5,\"p*\",B2:B5,\">4\")"), "1", "COUNTIFS wildcard");
eq(f("=AVERAGEIF(A2:A5,\"Apple\",B2:B5)"), "3.5", "AVERAGEIF");
eq(f("=VLOOKUP(\"Plum\",A2:C5,3,FALSE)"), "2.5", "VLOOKUP");
eq(f("=XLOOKUP(\"Pear\",A2:A5,B2:B5)"), "3", "XLOOKUP");
eq(f("=XLOOKUP(\"Kiwi\",A2:A5,B2:B5,\"none\")"), "none", "XLOOKUP not found");
eq(f("=INDEX(B2:B5,MATCH(\"Plum\",A2:A5,0))"), "8", "INDEX/MATCH");
eq(f("=LEFT(\"Bento\",3)&RIGHT(\"Bento\",2)&MID(\"Bento\",2,3)"), "Bentoent", "LEFT/RIGHT/MID");
eq(f("=FIND(\"n\",\"Bento\")"), "3", "FIND");
eq(f("=SUBSTITUTE(\"a-b-c\",\"-\",\"+\",2)"), "a-b+c", "SUBSTITUTE nth");
eq(f("=TEXT(1234.5,\"#,##0.00\")"), "1,234.50", "TEXT number");
eq(f("=TEXT(DATE(2026,3,5),\"dd mmm yyyy\")"), "05 Mar 2026", "TEXT date");
eq(f("=TEXTJOIN(\", \",TRUE,A2:A4)"), "Apple, Pear, Plum", "TEXTJOIN");
eq(f("=DATE(2026,1,31)"), "2026-01-31", "DATE shows as a date");
eq(f("=EOMONTH(D2,1)"), "2026-02-28", "EOMONTH");
eq(f("=YEAR(D3)*100+MONTH(D3)"), "202602", "YEAR/MONTH of date text");
eq(f("=D2+30"), "2026-02-14", "date arithmetic");
eq(f("=NETWORKDAYS(\"2026-11-02\",\"2026-11-13\")"), "10", "NETWORKDAYS");
eq(f("=MEDIAN(B2:B5)"), "4", "MEDIAN");
eq(f("=ROUND(STDEV(B2:B5),4)"), "2.6458", "STDEV");
eq(f("=RANK(8,B2:B5)"), "1", "RANK");
eq(f("=SUMPRODUCT(B2:B5,C2:C5)"), "31", "SUMPRODUCT");
eq(f("=ROUNDUP(2.341,2)&\"/\"&ROUNDDOWN(2.349,2)"), "2.35/2.34", "ROUNDUP/DOWN");
eq(f("=IFS(B2>10,\"big\",B2>3,\"mid\",TRUE,\"small\")"), "mid", "IFS");
eq(f("=SWITCH(A3,\"Apple\",1,\"Pear\",2,0)"), "2", "SWITCH");
eq(f("=ROUND(PMT(0.05/12,360,200000),2)"), "-1073.64", "PMT");
eq(f("=ROUND(NPV(0.1,-100,50,60,70),2)"), "43.3", "NPV");
eq(f("=ROUND(IRR({-100,50,60}),4)"), "0.0639", "IRR");
eq(f("=LET(x,5,y,x*2,x+y)"), "15", "LET");
eq(f("=LAMBDA(a,b,a*b)(3,4)"), "12", "LAMBDA call");
eq(f("=REDUCE(0,B2:B5,LAMBDA(t,v,t+v))"), "18", "REDUCE");
book.names.set("DOUBLE", { name: "Double", ref: "LAMBDA(x,x*2)" });
eq(f("=DOUBLE(21)"), "42", "named LAMBDA");
eq(f("=SUM(MAP(B2:B5,LAMBDA(v,v*10)))"), "180", "MAP");
eq(f("=SUM(BYROW(B2:C5,LAMBDA(r,SUM(r))))"), "23.8", "BYROW");
eq(f("=XMATCH(\"Plum\",A2:A5)"), "3", "XMATCH");
eq(f("=SUM(TAKE(B2:B5,2))"), "8", "TAKE");
eq(f("=SUM(CHOOSECOLS(B2:C5,2))"), "5.8", "CHOOSECOLS");
eq(f("=ROWS(VSTACK(A2:A3,A4:A5))"), "4", "VSTACK");
eq(f("=WORKDAY(\"2026-11-20\",1)"), "2026-11-23", "WORKDAY skips the weekend");
eq(f("=DATEDIF(\"2020-05-15\",\"2026-11-20\",\"Y\")"), "6", "DATEDIF");
eq(f("=TEXT(0.75,\"hh:mm\")"), "18:00", "TEXT time");
eq(f("=SUM(IFERROR(1/(B2:B5-3),0))"), "-0.3", "IFERROR over arrays");
eq(f("=SUM(INDIRECT(\"B2:B\"&5))"), "18", "INDIRECT");
eq(f("=SUM(OFFSET(B2,1,0,2,1))"), "11", "OFFSET");
eq(f("=LARGE(B2:B5,2)&\",\"&SMALL(B2:B5,1)"), "5,2", "LARGE/SMALL");
eq(f("=PERCENTILE(B2:B5,0.5)"), "4", "PERCENTILE");
eq(f("=PROPER(\"hello wide world\")"), "Hello Wide World", "PROPER");
eq(f("=COUNTA(SPLIT(\"a,b,,c\",\",\"))"), "3", "SPLIT");
eq(f("=CONCAT(TEXTSPLIT(\"a-b\",\"-\"))"), "ab", "TEXTSPLIT");
eq(f("=SUM(SEQUENCE(4,1,10,5))"), "70", "SEQUENCE args");
eq(f("=ISNUMBER(SEARCH(\"pp\",\"Apple\"))"), "TRUE", "SEARCH");
eq(f("=A99+1"), "1", "empty cell is 0");
eq(f("=NotAThing"), "#NAME?", "unknown name");
// Excel compatibility (values from Microsoft's documentation)
eq(f("=ROUND(NORM.DIST(42,40,1.5,TRUE),7)"), "0.9087888", "NORM.DIST");
eq(f("=ROUND(NORM.INV(0.908789,40,1.5),4)"), "42", "NORM.INV");
eq(f("=ROUND(NORM.S.DIST(1.333333,TRUE),6)"), "0.908789", "NORM.S.DIST");
eq(f("=ROUND(T.DIST(60,1,TRUE),7)"), "0.9946953", "T.DIST");
eq(f("=ROUND(T.INV(0.75,2),7)"), "0.8164966", "T.INV");
eq(f("=ROUND(T.DIST.2T(1.959999998,60),6)"), "0.054645", "T.DIST.2T");
eq(f("=ROUND(BINOM.DIST(6,10,0.5,FALSE),7)"), "0.2050781", "BINOM.DIST");
eq(f("=ROUND(POISSON.DIST(2,5,FALSE),6)"), "0.084224", "POISSON.DIST");
eq(f("=ROUND(EXPON.DIST(0.2,10,TRUE),8)"), "0.86466472", "EXPON.DIST");
eq(f("=ROUND(CHISQ.DIST(0.5,1,TRUE),8)"), "0.52049988", "CHISQ.DIST");
eq(f("=ROUND(CONFIDENCE.NORM(0.05,2.5,50),6)"), "0.692952", "CONFIDENCE.NORM");
eq(f("=BIN2DEC(\"1100100\")"), "100", "BIN2DEC");
eq(f("=DEC2HEX(100,4)"), "0064", "DEC2HEX");
eq(f("=HEX2DEC(\"A5\")"), "165", "HEX2DEC");
eq(f("=ROUND(CONVERT(1,\"lbm\",\"kg\"),7)"), "0.4535924", "CONVERT lbm");
eq(f("=CONVERT(68,\"F\",\"C\")"), "20", "CONVERT F");
eq(f("=SLN(30000,7500,10)"), "2250", "SLN");
eq(f("=ROUND(SYD(30000,7500,10,1),2)"), "4090.91", "SYD");
eq(f("=DDB(2400,300,10,1)"), "480", "DDB");
eq(f("=ROUND(DB(1000000,100000,6,1,7),2)"), "186083.33", "DB");
eq(f("=ROUND(EFFECT(0.0525,4),6)"), "0.053543", "EFFECT");
eq(f("=ROUND(CUMIPMT(0.09/12,30*12,125000,13,24,0),2)"), "-11135.23", "CUMIPMT");
eq(f("=ROUND(CUMPRINC(0.09/12,360,125000,13,24,0),4)"), "-934.1071", "CUMPRINC");
eq(f("=ROUND(MIRR({-120000,39000,30000,21000,37000,46000},0.1,0.12),6)"), "0.126094", "MIRR");
eq(f("=ROUND(PRICE(DATE(2008,2,15),DATE(2017,11,15),0.0575,0.065,100,2,0),5)"), "94.63436", "PRICE");
eq(f("=ROUND(YIELD(DATE(2008,2,15),DATE(2016,11,15),0.0575,95.04287,100,2,0),4)"), "0.065", "YIELD");
eq(f("=ROUND(DURATION(DATE(2018,7,1),DATE(2048,1,1),0.08,0.09,2,1),4)"), "10.9191", "DURATION");
eq(f("=ROUND(MDURATION(DATE(2008,1,1),DATE(2016,1,1),0.08,0.09,2,1),5)"), "5.73567", "MDURATION");
eq(f("=COUPNUM(DATE(2007,1,25),DATE(2008,11,15),2,1)"), "4", "COUPNUM");
eq(f("=COUPDAYS(DATE(2011,1,25),DATE(2011,11,15),2,1)"), "181", "COUPDAYS");
eq(f("=COUPDAYBS(DATE(2011,1,25),DATE(2011,11,15),2,1)"), "71", "COUPDAYBS");
eq(f("=COUPDAYSNC(DATE(2011,1,25),DATE(2011,11,15),2,1)"), "110", "COUPDAYSNC");
eq(f("=COUPNCD(DATE(2011,1,25),DATE(2011,11,15),2,1)"), "2011-05-15", "COUPNCD");
eq(f("=COUPPCD(DATE(2011,1,25),DATE(2011,11,15),2,1)"), "2010-11-15", "COUPPCD");
eq(f("=ROUND(ACCRINTM(DATE(2008,4,1),DATE(2008,6,15),0.1,1000,3),6)"), "20.547945", "ACCRINTM");
eq(f("=ROUND(INTRATE(DATE(2008,2,15),DATE(2008,5,15),1000000,1014420,2),5)"), "0.05768", "INTRATE");
eq(f("=ROUND(RECEIVED(DATE(2008,2,15),DATE(2008,5,15),1000000,0.0575,2),3)"), "1014584.654", "RECEIVED");
eq(f("=ROUND(PRICEMAT(DATE(2008,2,15),DATE(2008,4,13),DATE(2007,11,11),0.061,0.061,0),6)"), "99.984499", "PRICEMAT");
eq(f("=ROUND(YIELDMAT(DATE(2008,3,15),DATE(2008,11,3),DATE(2007,11,8),0.0625,100.0123,0),6)"), "0.060954", "YIELDMAT");
eq(f("=ROUND(YIELDDISC(DATE(2008,2,16),DATE(2008,3,1),99.795,100,2),6)"), "0.052823", "YIELDDISC");
eq(f("=ROUND(VDB(2400,300,10*365,0,1),2)"), "1.32", "VDB day");
eq(f("=VDB(2400,300,10*12,0,1)"), "40", "VDB month");
eq(f("=VDB(2400,300,10,0,1)"), "480", "VDB year");
eq(f("=ROUND(VDB(2400,300,10*12,6,18),2)"), "396.31", "VDB 6-18");
eq(f("=ROUND(KURT(3,4,5,2,3,4,5,6,4,7),6)"), "-0.1518", "KURT");
eq(f("=ROUND(SKEW(3,4,5,2,3,4,5,6,4,7),6)"), "0.359543", "SKEW");
eq(f("=ROMAN(499)"), "CDXCIX", "ROMAN");
eq(f("=ROUND(TRIMMEAN({4,5,6,7,2,3,4,5,1,2,3},0.2),3)"), "3.778", "TRIMMEAN");
eq(f("=REGEXREPLACE(\"abc123\",\"\\d\",\"#\")"), "abc###", "REGEXREPLACE");
eq(f("=REGEXEXTRACT(\"abc123\",\"\\d+\")"), "123", "REGEXEXTRACT");
eq(f("=REGEXTEST(\"Bento\",\"^ben\",1)"), "TRUE", "REGEXTEST");
eq(f("=SUM(B2:C5 C2:C3)"), "2", "intersection");
eq(f("=SUM((B2:B3,B5))"), "10", "union");
eq(f("=INDIRECT(\"R2C2\",FALSE)"), "5", "INDIRECT R1C1");
eq(f("=INDEX(GROUPBY(A2:A5,B2:B5,SUM),1,2)"), "7", "GROUPBY");
eq(f("=SUM(WRAPROWS(SEQUENCE(5),2,0))"), "15", "WRAPROWS");
eq(f("=SUBTOTAL(9,B2:B5)"), "18", "SUBTOTAL");
eq(f("=DSUM(A1:C5,\"Qty\",A1:A2)"), "7", "DSUM with criteria");
eq(f("=ROUND(F.DIST(15.2069,6,4,TRUE),2)"), "0.99", "F.DIST");
eq(f("=ROUND(GAMMA.DIST(10.00001131,9,2,FALSE),6)"), "0.032639", "GAMMA.DIST");
eq(f("=ROUND(LOGNORM.DIST(4,3.5,1.2,TRUE),7)"), "0.0390836", "LOGNORM.DIST");
eq(f("=ROUND(WEIBULL.DIST(105,20,100,TRUE),6)"), "0.929581", "WEIBULL.DIST");
eq(f("=ROUND(HYPGEOM.DIST(1,4,8,20,TRUE),4)"), "0.4654", "HYPGEOM.DIST");
eq(f("=ROUND(NEGBINOM.DIST(10,5,0.25,TRUE),7)"), "0.3135141", "NEGBINOM.DIST");
eq(f("=ROUND(FISHER(0.75),7)"), "0.9729551", "FISHER");
eq(f("=ROUND(PERCENTRANK.INC({13,12,11,8,4,3,2,1,1,1},2),3)"), "0.333", "PERCENTRANK.INC");
eq(f("=NETWORKDAYS.INTL(DATE(2006,1,1),DATE(2006,1,31))"), "22", "NETWORKDAYS.INTL");
eq(f("=DAYS360(DATE(2011,1,30),DATE(2011,12,31))"), "330", "DAYS360");
eq(f("=ROUND(TBILLPRICE(DATE(2008,3,31),DATE(2008,6,1),0.09),2)"), "98.45", "TBILLPRICE");
eq(f("=ROUND(DISC(DATE(2018,1,25),DATE(2018,6,15),97.975,100,1),6)"), "0.05242", "DISC");
eq(f("=ROUND(PRICEDISC(DATE(2008,2,16),DATE(2008,3,1),0.0525,100,2),5)"), "99.79583", "PRICEDISC");
eq(f("=ROUND(ACCRINT(DATE(2008,3,1),DATE(2008,8,31),DATE(2008,5,1),0.1,1000,2,0),6)"), "16.666667", "ACCRINT");
eq(f("=ROUND(ERF(0.745),7)"), "0.7079289", "ERF");
eq(f("=ROUND(BESSELJ(1.9,2),6)"), "0.329926", "BESSELJ");
eq(f("=IMSUM(\"3+4i\",\"5-3i\")"), "8+i", "IMSUM");
eq(f("=ROUND(Z.TEST({3,6,7,8,6,5,4,2,1,9},4),6)"), "0.090574", "Z.TEST");
eq(f("=TEXTJOIN(\",\",TRUE,FREQUENCY({79,85,78,85,50,81,95,88,97},{70,79,89}))"), "1,2,4,2", "FREQUENCY");
eq(f("=INDEX(LINEST({1,9,5,7},{0,4,2,3}),1,1)"), "2", "LINEST slope");
eq(f("=WORKDAY.INTL(DATE(2012,1,1),90,11)"), "2012-04-14", "WORKDAY.INTL");
eq(f("=SUM('Sheet1:Data 2'!A1)"), "10", "3-D reference");
// Spills
s1.setCells([{ r: 40, c: 0, v: "=SEQUENCE(3)" }]);
eq([s1.display(40, 0), s1.display(41, 0), s1.display(42, 0)], ["1", "2", "3"], "SEQUENCE spills");
s1.setCells([{ r: 40, c: 2, v: "=SORT(B2:B5,1,-1)" }]);
eq([s1.display(40, 2), s1.display(43, 2)], ["8", "2"], "SORT spills");
s1.setCells([{ r: 50, c: 0, v: "=UNIQUE(A2:A5)" }]);
eq([s1.display(50, 0), s1.display(51, 0), s1.display(52, 0), s1.display(53, 0)], ["Apple", "Pear", "Plum", ""], "UNIQUE");
s1.setCells([{ r: 60, c: 0, v: "=FILTER(A2:B5,B2:B5>4)" }]);
eq([s1.display(60, 0), s1.display(60, 1), s1.display(61, 0)], ["Apple", "5", "Plum"], "FILTER");
s1.setCells([{ r: 41, c: 0, v: "blocker" }]);
eq(s1.display(40, 0), "#SPILL!", "blocked spill");
s1.setCells([{ r: 41, c: 0, v: "" }]);
eq(s1.display(41, 0), "2", "unblocked");
eq(f("=SUM(A41#)"), "6", "spill reference");
eq(f("=SUM(B2:B5*C2:C5)"), "31", "array arithmetic");
// Insert a row on Sheet1: Data 2's reference to Sheet1 follows.
s2.setCells([{ r: 5, c: 0, v: "=Sheet1!B3" }]);
eq(s2.display(5, 0), "3", "ref into Sheet1");
s1.insertRows(0, 1);
eq([s2.raw(5, 0), s2.display(5, 0)], ["=Sheet1!B4", "3"], "cross-sheet shift on insert");
s1.undo();
eq(s2.raw(5, 0), "=Sheet1!B3", "undo restores cross-sheet ref");
book.renameSheet(s1, "Fruit stall");
eq(s2.raw(5, 0), "='Fruit stall'!B3", "rename sheet rewrites refs");
eq(book.names.get("QTY")!.ref, "'Fruit stall'!$B$2:$B$5", "rename sheet rewrites names");

// Sorting moves formulas like copies: their own-row references follow them.
{
  const b2 = new Book("s", null);
  const d = new Doc("s", null, b2); b2.sheets.push(d);
  d.load([["5", "1", "=A1-B1"], ["2", "9", "=A2-B2"], ["7", "3", "=A3-B3"]]);
  d.sortBy(2, false);
  eq(d.rows.map((r) => r[2]), ["=A1-B1", "=A2-B2", "=A3-B3"], "sorted formulas point at their own rows");
  eq([0, 1, 2].map((r) => d.display(r, 2)), ["-7", "4", "4"], "sorted results");
  eq(d.rows.map((r) => r[0]), ["2", "5", "7"], "sorted rows");
  d.undo();
  eq(d.rows.map((r) => r[2] + "|" + r[0]), ["=A1-B1|5", "=A2-B2|2", "=A3-B3|7"], "undo sort");
}

// Inserted rows/columns take the formatting and size of the one they're next to.
{
  const b3 = new Book("i", null);
  const d = new Doc("i", null, b3); b3.sheets.push(d);
  d.load([["a", "b"], ["c", "d"]]);
  const bold = d.intern({ b: true, ha: "c" });
  d.setCells([{ r: 0, c: 1, style: bold }, { r: 1, c: 1, style: bold }]);
  d.widths.set(1, 200);
  d.insertCols(1, 1, 1);
  eq([d.style(0, 1).b, d.style(1, 1).ha, d.width(1), d.raw(0, 1), d.raw(0, 2), d.style(0, 2).b], [true, "c", 200, "", "b", true], "insert column takes formatting");
  d.undo();
  eq([d.raw(0, 1), d.width(1), d.style(0, 1).b], ["b", 200, true], "undo insert column");
  d.setRowHeights([1], 40);
  d.insertRows(2, 1, 1);
  eq([d.style(2, 1).b, d.rowHeight(2), d.raw(2, 0)], [true, 40, ""], "insert row below takes formatting and height");
}

/* Open-ended ranges: A10:C runs from row 10 to the end of the sheet (as in Google Sheets). */
{
  const d = new Doc("o", null);
  d.load([["1", "10"], ["2", "20"], ["3", "30"], ["4", "40"]]);
  d.setCells([{ r: 0, c: 3, v: "=SUM(A2:A)" }, { r: 1, c: 3, v: "=SUM(A3:B)" }, { r: 2, c: 3, v: "=SUM(A:A)" }, { r: 3, c: 3, v: "=COUNT($A$2:$A)" }]);
  eq([d.display(0, 3), d.display(1, 3), d.display(2, 3), d.display(3, 3)], ["9", "77", "10", "3"], "A2:A, A3:B, A:A and $A$2:$A");
  d.setCells([{ r: 9, c: 0, v: "100" }]);
  eq(d.display(0, 3), "109", "a value typed further down is included");
  eq(shiftFormula("=SUM(A10:C)", "row", 2, 3), "=SUM(A13:C)", "inserting rows above moves the start row");
  eq(shiftFormula("=SUM(A10:C)", "row", 20, 3), "=SUM(A10:C)", "inserting rows below leaves it");
  eq(shiftFormula("=SUM(A10:C)", "col", 1, 1), "=SUM(A10:D)", "inserting a column inside widens it");
  eq(offsetFormula("=SUM(A10:C)", 2, 1), "=SUM(B12:D)", "copying moves it like a reference");
  eq(offsetFormula("=SUM($A$10:C)", 2, 1), "=SUM($A$10:D)", "$ parts stay put");
  eq(offsetFormula("=SUM(A1:A10)", 1, 0), "=SUM(A2:A11)", "an ordinary range is unchanged");
}

done("FORMULAS");
