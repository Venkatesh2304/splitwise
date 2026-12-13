from django.db import migrations, models

class Migration(migrations.Migration):
    dependencies = [('expenses', '0007_expenseshare_share_units')]
    operations = [
        migrations.AddField(
            model_name='expense', name='split_note',
            field=models.TextField(blank=True, default=''),
        ),
    ]
