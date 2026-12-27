-- The supplied catalogue includes zero-spice dishes.
ALTER TABLE "Dish" DROP CONSTRAINT "Dish_check",
  ADD CONSTRAINT "Dish_catalog_values_check"
  CHECK ("pricePaise" >= 0 AND "prepMinutes" >= 0 AND "spiceLevel" BETWEEN 0 AND 5);
