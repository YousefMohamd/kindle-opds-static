UPDATE books SET title='الأغنية بين الماضي والحاضر في 
المجتمع المصري',author='',country='',source='drive:1EFegWouzH4CXHzX2N-NfD18mJbtDLQAP',kind='drive',ext='pdf',size='644.9 KB',date='2024-08-09',filename='الأغنية بين الماضي والحاضر في 
المجتمع المصري.pdf' WHERE url='https://drive.google.com/file/d/1imVa-5uquCCnfgOWQUeSEljKthhdt2Ca/view';
DELETE FROM books_fts WHERE rowid = (SELECT id FROM books WHERE url='https://drive.google.com/file/d/1imVa-5uquCCnfgOWQUeSEljKthhdt2Ca/view');
INSERT OR IGNORE INTO books_fts(rowid,title,author) SELECT id,'اغنيه بين ماضي والحاضر في مجتمع مصري','' FROM books WHERE url='https://drive.google.com/file/d/1imVa-5uquCCnfgOWQUeSEljKthhdt2Ca/view';
